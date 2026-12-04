import { Injectable } from '@nestjs/common';
import type { WhatsAppConnection } from '@prisma/client';
import type { ConnectionDto, ConnectionInput, SelectedTemplatesInput, TemplateInfo, WebhookLogEntry } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { getRecentAppLogs, type AppLogEntry } from '../../common/app-log';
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

  private async readWebhookLogs(take = 50): Promise<WebhookLogEntry[]> {
    const rows = await this.prisma.auditLog.findMany({
      where: { entity: 'WhatsAppConnection', action: { in: ['whatsapp.webhook', 'whatsapp.webhook_error'] } },
      orderBy: { createdAt: 'desc' },
      take,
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

  private async readOutboundLogs(take = 50): Promise<WebhookLogEntry[]> {
    const rows = await this.prisma.auditLog.findMany({
      where: { entity: 'WhatsAppConnection', action: 'whatsapp.otp' },
      orderBy: { createdAt: 'desc' },
      take,
    });
    return rows.map((r) => {
      const d = (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
      const suffix = typeof d.phoneSuffix === 'string' ? d.phoneSuffix : '******';
      const httpStr = typeof d.httpStatus === 'number' ? ` · HTTP ${d.httpStatus}` : '';
      return {
        id: r.id,
        at: r.createdAt.toISOString(),
        ok: d.ok !== false,
        event: typeof d.provider === 'string' ? `otp (${d.provider})` : 'otp',
        status: typeof d.status === 'string' ? d.status : null,
        messageId: typeof d.messageId === 'string' ? d.messageId : typeof d.localMessageId === 'string' ? d.localMessageId : null,
        detail: typeof d.error === 'string' ? `${suffix}${httpStr} · ${d.error}` : `${suffix}${httpStr}`,
      };
    });
  }

  private maskSenderNumber(enc: string | null | undefined): string | null {
    if (!enc) return null;
    try {
      const raw = decryptSecret(enc);
      if (!raw) return null;
      return raw.length > 4 ? `${'•'.repeat(Math.max(4, raw.length - 4))}${raw.slice(-4)}` : '••••';
    } catch {
      return '••••';
    }
  }

  toDto(c: WhatsAppConnection, webhookLogs?: WebhookLogEntry[], outboundLogs?: WebhookLogEntry[]): ConnectionDto {
    const latest = webhookLogs?.[0];
    return {
      provider: c.provider,
      baseUrl: c.baseUrl,
      profileId: c.profileId,
      hasApiKey: Boolean(c.apiKeyEnc),
      hasSenderNumber: Boolean(c.senderNumberEnc),
      senderNumberMasked: this.maskSenderNumber(c.senderNumberEnc),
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
      activeOtpTemplate: c.otpTemplateName ?? config.WHATSAPP_OTP_TEMPLATE ?? null,
      otpTemplateName: c.otpTemplateName ?? null,
      otpTemplateLanguage: c.otpTemplateLanguage ?? null,
      receiptTemplateName: c.receiptTemplateName ?? null,
      receiptTemplateLanguage: c.receiptTemplateLanguage ?? null,
      ...(webhookLogs
        ? {
            lastWebhookAt: latest?.at ?? null,
            lastWebhookOk: latest ? latest.ok : null,
            lastWebhookEvent: latest?.event ?? null,
            lastWebhookMessage: latest?.detail ?? null,
            webhookLogs,
          }
        : {}),
      ...(outboundLogs ? { outboundLogs } : {}),
    };
  }

  async getDeveloperLogs(): Promise<{
    outboundLogs: WebhookLogEntry[];
    webhookLogs: WebhookLogEntry[];
    auditLogs: { id: string; at: string; actorId: string | null; action: string; entity: string; entityId: string | null; detail: string; ok: boolean }[];
    orderEvents: { id: string; at: string; orderId: string; orderNo: number | null; from: string | null; to: string; actorId: string | null; note: string | null }[];
    appLogs: AppLogEntry[];
  }> {
    const [outboundLogs, webhookLogs, rawAudit, rawEvents] = await Promise.all([
      this.readOutboundLogs(50),
      this.readWebhookLogs(50),
      this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
      this.prisma.orderEvent.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: { order: { select: { orderNo: true } } },
      }),
    ]);
    const auditLogs = rawAudit.map((r) => {
      const d = (r.data && typeof r.data === 'object' ? r.data : null) as Record<string, unknown> | null;
      const ok = !r.action.includes('error') && d?.ok !== false;
      const safeData = d
        ? Object.fromEntries(
            Object.entries(d).map(([k, v]) => [
              k,
              /key|token|secret|password/i.test(k) ? '[REDACTED]' : v,
            ]),
          )
        : null;
      return {
        id: r.id,
        at: r.createdAt.toISOString(),
        actorId: r.actorId,
        action: r.action,
        entity: r.entity,
        entityId: r.entityId,
        detail: safeData ? JSON.stringify(safeData) : '',
        ok,
      };
    });
    const orderEvents = rawEvents.map((e) => ({
      id: e.id,
      at: e.createdAt.toISOString(),
      orderId: e.orderId,
      orderNo: e.order?.orderNo ?? null,
      from: e.from,
      to: e.to,
      actorId: e.actorId,
      note: e.note,
    }));
    return { outboundLogs, webhookLogs, auditLogs, orderEvents, appLogs: getRecentAppLogs(150) };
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
        ...(input.senderNumber ? { senderNumberEnc: encryptSecret(input.senderNumber) } : {}),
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
      senderNumberChanged: Boolean(input.senderNumber),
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
      let defaultSenderPhone: string | null = null;
      if (c.senderNumberEnc) {
        try {
          defaultSenderPhone = decryptSecret(c.senderNumberEnc);
        } catch {
          defaultSenderPhone = null;
        }
      }
      return new InHouseProvider(baseUrl, key, defaultSenderPhone);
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

  async getOtpTemplate(): Promise<{ name: string; language: string } | null> {
    const c = await this.getRow();
    if (c.otpTemplateName) return { name: c.otpTemplateName, language: c.otpTemplateLanguage || 'en' };
    if (config.WHATSAPP_OTP_TEMPLATE) return { name: config.WHATSAPP_OTP_TEMPLATE, language: config.WHATSAPP_OTP_LANGUAGE };
    return null;
  }

  async getReceiptTemplate(): Promise<{ name: string; language: string; variableCount: number; headerImageUrl?: string | null } | null> {
    const c = await this.getRow();
    if (!c.receiptTemplateName) return null;
    const defaultHeader =
      config.WHATSAPP_RECEIPT_HEADER_IMAGE_URL ??
      (c.receiptTemplateName === 'order_confirmed' && config.CUSTOMER_ORIGIN.startsWith('https://')
        ? `${config.CUSTOMER_ORIGIN.replace(/\/+$/, '')}/receipt-header.png`
        : null);
    return {
      name: c.receiptTemplateName,
      language: c.receiptTemplateLanguage || 'en',
      variableCount: c.receiptTemplateVarCount ?? 3,
      ...(defaultHeader ? { headerImageUrl: defaultHeader } : {}),
    };
  }

  async saveTemplates(input: SelectedTemplatesInput, actorId: string): Promise<ConnectionDto> {
    const all = await this.templates();
    const approved = all.filter((t) => t.status.toUpperCase() === 'APPROVED');

    const match = (name: string | null | undefined, lang: string | null | undefined, requiredCategory: 'AUTHENTICATION' | 'UTILITY', field: string) => {
      if (!name) return null;
      const found = approved.find(
        (t) =>
          t.name === name &&
          (!lang || t.language === lang) &&
          t.category.toUpperCase() === requiredCategory,
      );
      if (!found) {
        throw appError(400, 'VALIDATION', `Select an approved ${requiredCategory} template`, {
          fieldErrors: { [field]: [`Must be an approved ${requiredCategory} template`] },
        });
      }
      return found;
    };

    const otp = match(input.otpTemplateName, input.otpTemplateLanguage, 'AUTHENTICATION', 'otpTemplateName');
    const receipt = match(input.receiptTemplateName, input.receiptTemplateLanguage, 'UTILITY', 'receiptTemplateName');

    const row = await this.prisma.whatsAppConnection.update({
      where: { id: 1 },
      data: {
        ...(input.otpTemplateName !== undefined ? { otpTemplateName: otp?.name ?? null, otpTemplateLanguage: otp?.language ?? null } : {}),
        ...(input.receiptTemplateName !== undefined
          ? {
              receiptTemplateName: receipt?.name ?? null,
              receiptTemplateLanguage: receipt?.language ?? null,
              receiptTemplateVarCount: receipt?.variableCount ?? null,
            }
          : {}),
        updatedById: actorId,
      },
    });
    await this.audit.log(actorId, 'whatsapp.templates', 'WhatsAppConnection', '1', {
      otpTemplateName: row.otpTemplateName,
      otpTemplateLanguage: row.otpTemplateLanguage,
      receiptTemplateName: row.receiptTemplateName,
      receiptTemplateLanguage: row.receiptTemplateLanguage,
    });
    return this.toDto(row);
  }
}
