import { Injectable } from '@nestjs/common';
import type { WhatsAppConnection } from '@prisma/client';
import type { ConnectionDto, ConnectionInput, TemplateInfo, WebhookLogEntry } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { appError } from '../../common/errors';
import { decryptSecret, encryptSecret } from '../../common/crypto';
import { config } from '../../config';
import { InHouseProvider, MetaCloudProvider, ProviderError, type MessagingPort } from './providers';

@Injectable()
export class ConnectionService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  getRow(): Promise<WhatsAppConnection> {
    return this.prisma.whatsAppConnection.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  }

  private callbackBaseUrl(): string {
    const origin = (config.PUBLIC_API_ORIGIN ?? config.RENDER_EXTERNAL_URL ?? config.WEB_ORIGIN).replace(/\/+$/, '');
    return `${origin}/api/integrations/v1`;
  }

  private async readWebhookLogs(): Promise<WebhookLogEntry[]> {
    const rows = await this.prisma.auditLog.findMany({
      where: { entity: 'WhatsAppConnection', action: { in: ['whatsapp.webhook', 'whatsapp.webhook_error'] } },
      orderBy: { createdAt: 'desc' },
      take: 15,
    });
    return rows.map((r) => {
      const d = (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
      return {
        id: r.id,
        at: r.createdAt.toISOString(),
        ok: r.action === 'whatsapp.webhook' && d.ok !== false,
        event: typeof d.event === 'string' ? d.event : 'webhook',
        status: typeof d.status === 'string' ? d.status : null,
        messageId: typeof d.messageId === 'string' ? d.messageId : null,
        detail: typeof d.detail === 'string' ? d.detail : typeof d.error === 'string' ? d.error : 'Received',
      };
    });
  }

  toDto(c: WhatsAppConnection, webhookLogs?: WebhookLogEntry[]): ConnectionDto {
    const latest = webhookLogs?.[0];
    return {
      provider: c.provider,
      baseUrl: c.baseUrl,
      profileId: c.profileId,
      hasApiKey: Boolean(c.apiKeyEnc),
      metaPhoneNumberId: c.metaPhoneNumberId,
      metaWabaId: c.metaWabaId,
      metaApiVersion: c.metaApiVersion,
      hasMetaAccessToken: Boolean(c.metaAccessTokenEnc),
      sendRatePerSecond: c.sendRatePerSecond,
      sendWindowStartHour: c.sendWindowStartHour,
      sendWindowEndHour: c.sendWindowEndHour,
      lastTestAt: c.lastTestAt?.toISOString() ?? null,
      lastTestOk: c.lastTestOk,
      lastTestMessage: c.lastTestMessage,
      callbackBaseUrl: this.callbackBaseUrl(),
      activeOtpTemplate: config.WHATSAPP_OTP_TEMPLATE ?? null,
      ...(webhookLogs
        ? {
            lastWebhookAt: latest?.at ?? null,
            lastWebhookOk: latest ? latest.ok : null,
            lastWebhookEvent: latest?.event ?? null,
            lastWebhookMessage: latest?.detail ?? null,
            webhookLogs,
          }
        : {}),
    };
  }

  async get(): Promise<ConnectionDto> {
    const [row, logs] = await Promise.all([this.getRow(), this.readWebhookLogs()]);
    return this.toDto(row, logs);
  }

  async save(input: ConnectionInput, actorId: string): Promise<ConnectionDto> {
    if (input.provider === 'INHOUSE' && config.NODE_ENV === 'production' && !input.baseUrl?.startsWith('https://')) {
      throw appError(400, 'VALIDATION', 'Use an https:// URL in production', { fieldErrors: { baseUrl: ['Must start with https://'] } });
    }
    const cur = await this.getRow();
    const row = await this.prisma.whatsAppConnection.update({
      where: { id: 1 },
      data: {
        provider: input.provider,
        baseUrl: input.baseUrl ?? '',
        profileId: input.profileId ?? '',
        metaPhoneNumberId: input.metaPhoneNumberId ?? '',
        metaWabaId: input.metaWabaId ?? '',
        metaApiVersion: input.metaApiVersion,
        sendRatePerSecond: input.sendRatePerSecond,
        sendWindowStartHour: input.sendWindowStartHour,
        sendWindowEndHour: input.sendWindowEndHour,
        // Secrets: empty input keeps the stored value.
        ...(input.apiKey ? { apiKeyEnc: encryptSecret(input.apiKey) } : {}),
        ...(input.metaAccessToken ? { metaAccessTokenEnc: encryptSecret(input.metaAccessToken) } : {}),
        // Settings changed → previous test result no longer applies.
        lastTestOk: null,
        lastTestMessage: null,
        updatedById: actorId,
      },
    });
    await this.audit.log(actorId, 'whatsapp.connection', 'WhatsAppConnection', '1', {
      provider: [cur.provider, row.provider],
      apiKeyChanged: Boolean(input.apiKey),
      metaTokenChanged: Boolean(input.metaAccessToken),
    });
    return this.toDto(row);
  }

  /** Builds the adapter for the configured provider or explains what is missing. */
  async port(): Promise<MessagingPort> {
    const c = await this.getRow();
    if (c.provider === 'INHOUSE') {
      const key = decryptSecret(c.apiKeyEnc);
      const baseUrl = c.baseUrl?.trim() || 'https://api.leadforyourbusiness.com';
      if (!key) throw appError(400, 'NOT_CONFIGURED', 'Set the Lead API key first');
      return new InHouseProvider(baseUrl, key);
    }
    if (c.provider === 'META_CLOUD') {
      const token = decryptSecret(c.metaAccessTokenEnc);
      if (!c.metaPhoneNumberId || !c.metaWabaId || !token) throw appError(400, 'NOT_CONFIGURED', 'Set the Meta phone number ID, WABA ID and access token first');
      return new MetaCloudProvider(c.metaPhoneNumberId, c.metaWabaId, c.metaApiVersion, token);
    }
    throw appError(400, 'NOT_CONFIGURED', 'Connect WhatsApp first (Marketing → WhatsApp connection)');
  }

  async test(actorId: string): Promise<ConnectionDto> {
    let ok = false;
    let message: string;
    try {
      message = await (await this.port()).test();
      ok = true;
    } catch (e) {
      message = e instanceof ProviderError || e instanceof Error ? e.message : 'Connection failed';
    }
    const row = await this.prisma.whatsAppConnection.update({ where: { id: 1 }, data: { lastTestAt: new Date(), lastTestOk: ok, lastTestMessage: message.slice(0, 300) } });
    await this.audit.log(actorId, 'whatsapp.test', 'WhatsAppConnection', '1', { ok });
    return this.toDto(row);
  }

  async templates(): Promise<TemplateInfo[]> {
    try {
      return await (await this.port()).listTemplates();
    } catch (e) {
      if (e instanceof ProviderError) throw appError(502, 'PROVIDER_ERROR', `WhatsApp service: ${e.message}`);
      throw e;
    }
  }
}
