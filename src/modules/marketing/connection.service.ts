import { Injectable } from '@nestjs/common';
import type { Prisma, WhatsAppConnection } from '@prisma/client';
import type {
  ConnectionDto,
  ConnectionInput,
  SelectedTemplatesInput,
  TemplateInfo,
  TemplateMappingConfig,
  TemplateMappingsState,
  WebhookLogEntry,
} from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { getRecentAppLogs, type AppLogEntry } from '../../common/app-log';
import { appError } from '../../common/errors';
import { decryptSecret, encryptSecret } from '../../common/crypto';
import { config } from '../../config';
import { InHouseProvider, MetaCloudProvider, ProviderError, type MessagingPort } from './providers';
import { validateTemplateMappingAgainstLead, type TemplateVariableContext } from './template-variables';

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

  private readMappings(c: WhatsAppConnection): TemplateMappingsState {
    const raw = (c as WhatsAppConnection & { templateMappings?: unknown }).templateMappings;
    if (!raw || typeof raw !== 'object') return {};
    return raw as TemplateMappingsState;
  }

  toDto(c: WhatsAppConnection, webhookLogs?: WebhookLogEntry[], outboundLogs?: WebhookLogEntry[]): ConnectionDto {
    const latest = webhookLogs?.[0];
    const mappings = this.readMappings(c);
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
      otpMapping: mappings.otp ?? null,
      receiptTemplateName: c.receiptTemplateName ?? null,
      receiptTemplateLanguage: c.receiptTemplateLanguage ?? null,
      receiptMapping: mappings.receipt ?? null,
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

  private defaultReceiptHeaderImageUrl(templateName: string | null | undefined): string | null {
    return (
      config.WHATSAPP_RECEIPT_HEADER_IMAGE_URL ??
      (templateName === 'order_confirmed' && config.CUSTOMER_ORIGIN.startsWith('https://')
        ? `${config.CUSTOMER_ORIGIN.replace(/\/+$/, '')}/receipt-header.png`
        : null)
    );
  }

  async getOtpTemplate(): Promise<{ name: string; language: string; mapping?: TemplateMappingConfig | null } | null> {
    const c = await this.getRow();
    const mappings = this.readMappings(c);
    if (c.otpTemplateName) return { name: c.otpTemplateName, language: c.otpTemplateLanguage || 'en', mapping: mappings.otp ?? null };
    if (config.WHATSAPP_OTP_TEMPLATE) return { name: config.WHATSAPP_OTP_TEMPLATE, language: config.WHATSAPP_OTP_LANGUAGE, mapping: null };
    return null;
  }

  async getReceiptTemplate(): Promise<{
    name: string;
    language: string;
    variableCount: number;
    headerImageUrl?: string | null;
    mapping?: TemplateMappingConfig | null;
  } | null> {
    const c = await this.getRow();
    if (!c.receiptTemplateName) return null;
    const mappings = this.readMappings(c);
    const defaultHeader = mappings.receipt?.headerImageUrl?.trim() || this.defaultReceiptHeaderImageUrl(c.receiptTemplateName);
    return {
      name: c.receiptTemplateName,
      language: c.receiptTemplateLanguage || 'en',
      variableCount: c.receiptTemplateVarCount ?? 3,
      ...(defaultHeader ? { headerImageUrl: defaultHeader } : {}),
      mapping: mappings.receipt ?? null,
    };
  }

  /** Loads full order, customer, items, branch, payment, GST, and shop context for receipt template resolution. */
  async getReceiptContext(orderId: string): Promise<TemplateVariableContext | null> {
    const [order, shop] = await Promise.all([
      this.prisma.order.findUnique({
        where: { id: orderId },
        include: {
          items: true,
          branch: true,
          table: true,
          customer: true,
          invoice: true,
          payments: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
      this.prisma.settings.findUnique({ where: { id: 1 } }),
    ]);
    if (!order) return null;
    return {
      shop: shop
        ? {
            shopName: shop.shopName,
            address: shop.address,
            phone: shop.phone,
            gstin: shop.gstin,
            fssaiNo: shop.fssaiNo,
            sacCode: shop.sacCode,
          }
        : null,
      branch: {
        id: order.branch.id,
        code: order.branch.code,
        name: order.branch.name,
        address: order.branch.address,
        phone: order.branch.phone,
        gstin: order.branch.gstin,
        fssaiNo: order.branch.fssaiNo,
        isMain: order.branch.isMain,
      },
      customer: {
        name: order.customer.name,
        phone: order.customer.phone,
        email: order.customer.email,
        gstin: order.customer.gstin,
      },
      order: {
        id: order.id,
        orderNo: order.orderNo,
        type: order.type,
        status: order.status,
        paymentStatus: order.paymentStatus,
        billType: order.billType,
        customerName: order.customerName,
        customerGstin: order.customerGstin,
        note: order.note,
        tableLabel: order.table?.label ?? null,
        subtotalPaise: order.subtotalPaise,
        discountPaise: order.discountPaise,
        couponCode: order.couponCode,
        couponDiscountPaise: order.couponDiscountPaise,
        taxablePaise: order.taxablePaise,
        gstRateBp: order.gstRateBp,
        cgstPaise: order.cgstPaise,
        sgstPaise: order.sgstPaise,
        totalPaise: order.totalPaise,
        billToken: order.billToken,
        createdAt: order.createdAt,
        paidAt: order.paidAt,
        items: order.items.map((i) => ({ name: i.name, qty: i.qty })),
      },
      invoice: order.invoice ? { number: order.invoice.number } : null,
      payment: order.payments[0]
        ? {
            method: order.payments[0].method,
            provider: order.payments[0].provider,
            amountPaise: order.payments[0].amountPaise,
          }
        : null,
      customerOrigin: config.CUSTOMER_ORIGIN,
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

    if (otp && input.otpMapping !== undefined) {
      const errs = validateTemplateMappingAgainstLead(otp, input.otpMapping, { kind: 'otp' });
      if (errs.length) {
        throw appError(400, 'VALIDATION', errs[0]!, { fieldErrors: { otpMapping: errs } });
      }
    }
    if (receipt && input.receiptMapping !== undefined) {
      const errs = validateTemplateMappingAgainstLead(receipt, input.receiptMapping, {
        kind: 'receipt',
        defaultHeaderImageUrl: this.defaultReceiptHeaderImageUrl(receipt.name),
      });
      if (errs.length) {
        throw appError(400, 'VALIDATION', errs[0]!, { fieldErrors: { receiptMapping: errs } });
      }
    }

    const cur = await this.getRow();
    const curMappings = this.readMappings(cur);
    const nextMappings: TemplateMappingsState = {
      ...curMappings,
      ...(input.otpTemplateName !== undefined
        ? { otp: otp ? (input.otpMapping !== undefined ? input.otpMapping : cur.otpTemplateName === otp.name ? curMappings.otp ?? null : null) : null }
        : {}),
      ...(input.receiptTemplateName !== undefined
        ? {
            receipt: receipt
              ? input.receiptMapping !== undefined
                ? input.receiptMapping
                : cur.receiptTemplateName === receipt.name
                  ? curMappings.receipt ?? null
                  : null
              : null,
          }
        : {}),
    };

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
        templateMappings: nextMappings as Prisma.InputJsonValue,
        updatedById: actorId,
      },
    });
    await this.audit.log(actorId, 'whatsapp.templates', 'WhatsAppConnection', '1', {
      otpTemplateName: row.otpTemplateName,
      otpTemplateLanguage: row.otpTemplateLanguage,
      receiptTemplateName: row.receiptTemplateName,
      receiptTemplateLanguage: row.receiptTemplateLanguage,
      hasOtpMapping: Boolean(nextMappings.otp),
      hasReceiptMapping: Boolean(nextMappings.receipt),
    });
    return this.toDto(row);
  }
}
