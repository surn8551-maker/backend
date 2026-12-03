import { Body, CanActivate, Controller, Delete, ExecutionContext, Get, HttpCode, Injectable, Logger, Param, Post, Query, Req, type RawBodyRequest, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  apiKeyCreateSchema,
  integrationContactsQuerySchema,
  integrationOptOutSchema,
  integrationStatusSchema,
  toWaId,
  type ApiKeyDto,
  type IntegrationContact,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { sha256 } from '../../common/crypto';
import { iso } from '../../common/util';
import { config } from '../../config';

type KeyedRequest = RawBodyRequest<Request> & { apiKeyId?: string };

function safeEqualSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function verifyWebhookSignature(rawBody: Buffer, signatureHeader: string, secret: string): boolean {
  const sigHex = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sigHex)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(sigHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Authenticates inbound integration & webhook calls:
 * - X-Webhook-Signature: HMAC-SHA256 of raw JSON body using LEAD_WEBHOOK_SECRET (optional sha256= prefix)
 * - Authorization: Bearer lfc_live_... or x-api-key: lfc_live_...
 * - Optional x-webhook-secret matching LEAD_WEBHOOK_SECRET when configured
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly log = new Logger('WhatsAppWebhookAuth');
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<KeyedRequest>();
    const signature = req.get('x-webhook-signature')?.trim();
    if (signature) {
      if (!config.LEAD_WEBHOOK_SECRET || !req.rawBody || !verifyWebhookSignature(req.rawBody, signature, config.LEAD_WEBHOOK_SECRET)) {
        const reason = !config.LEAD_WEBHOOK_SECRET
          ? 'LEAD_WEBHOOK_SECRET not configured'
          : !req.rawBody
            ? 'Missing rawBody for HMAC verification'
            : 'Invalid X-Webhook-Signature';
        this.log.warn(JSON.stringify({ event: 'whatsapp.webhook.rejected', timestamp: new Date().toISOString(), path: req.path, reason }));
        throw appError(401, 'UNAUTHENTICATED', 'Invalid webhook signature');
      }
      return true;
    }
    const webhookSecret = req.get('x-webhook-secret')?.trim();
    if (webhookSecret) {
      if (config.LEAD_WEBHOOK_SECRET && safeEqualSecret(webhookSecret, config.LEAD_WEBHOOK_SECRET)) {
        return true;
      }
      this.log.warn(JSON.stringify({ event: 'whatsapp.webhook.rejected', timestamp: new Date().toISOString(), path: req.path, reason: 'Invalid x-webhook-secret' }));
      throw appError(401, 'UNAUTHENTICATED', 'Invalid webhook secret');
    }
    const bearer = req.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
    const headerKey = req.get('x-api-key')?.trim();
    const raw = bearer || headerKey;
    if (!raw?.startsWith('lfc_live_')) {
      this.log.warn(JSON.stringify({ event: 'whatsapp.webhook.rejected', timestamp: new Date().toISOString(), path: req.path, reason: 'Missing or invalid API key' }));
      throw appError(401, 'UNAUTHENTICATED', 'Missing or invalid API key');
    }
    const key = await this.prisma.integrationApiKey.findUnique({ where: { keyHash: sha256(raw) } });
    if (!key || key.revokedAt) {
      this.log.warn(JSON.stringify({ event: 'whatsapp.webhook.rejected', timestamp: new Date().toISOString(), path: req.path, reason: 'Unknown or revoked API key' }));
      throw appError(401, 'UNAUTHENTICATED', 'Missing or invalid API key');
    }
    if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) {
      await this.prisma.integrationApiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
    }
    req.apiKeyId = key.id;
    return true;
  }
}

/** Accepts 9876543210, +91 98765 43210 or 919876543210 and returns the 10-digit number. */
function normalisePhone(p: string): string | null {
  const d = p.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

const RANK = { PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4, SKIPPED: 4 } as const;

/**
 * Integration API for the in-house WhatsApp marketing tool (server-to-server, API key auth, CSRF-exempt).
 * Contract documented in docs/whatsapp-integration.md.
 */
@Controller('integrations/v1')
@UseGuards(ApiKeyGuard)
export class IntegrationApiController {
  private readonly log = new Logger('WhatsAppWebhook');
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  @Get('ping')
  ping() {
    return { ok: true, service: 'lakhan-food-corner', time: new Date().toISOString() };
  }

  /** Opted-in customers only. Use updatedSince for incremental sync. */
  @Get('contacts')
  async contacts(@Query(new ZodPipe(integrationContactsQuerySchema)) q: z.infer<typeof integrationContactsQuerySchema>) {
    const where = { marketingOptIn: true, marketingOptOutAt: null, ...(q.updatedSince ? { updatedAt: { gte: new Date(q.updatedSince) } } : {}) };
    const [total, rows] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({ where, orderBy: { updatedAt: 'asc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    ]);
    const stats = await this.prisma.order.groupBy({
      by: ['customerId'],
      where: { customerId: { in: rows.map((r) => r.id) }, paymentStatus: 'PAID' },
      _count: { _all: true },
      _sum: { totalPaise: true },
      _max: { paidAt: true },
    });
    const m = new Map(stats.map((s) => [s.customerId, s]));
    const items: IntegrationContact[] = rows.map((c) => ({
      waId: toWaId(c.phone),
      name: c.name,
      optedInAt: (c.marketingOptInAt ?? c.updatedAt).toISOString(),
      orders: m.get(c.id)?._count._all ?? 0,
      totalSpentPaise: m.get(c.id)?._sum.totalPaise ?? 0,
      lastOrderAt: iso(m.get(c.id)?._max.paidAt),
      firstSeenAt: c.createdAt.toISOString(),
    }));
    return { items, total, page: q.page, pageSize: q.pageSize };
  }

  /** Customer replied STOP / unsubscribed in WhatsApp. Idempotent. */
  @Post('opt-outs')
  @HttpCode(200)
  async optOut(@Body(new ZodPipe(integrationOptOutSchema)) b: z.infer<typeof integrationOptOutSchema>) {
    return this.applyOptOut(b.phone, b.reason);
  }

  /** Delivery receipts for campaign messages (sent → delivered → read, or failed). Out-of-order safe. */
  @Post('message-status')
  @HttpCode(200)
  async status(@Body(new ZodPipe(integrationStatusSchema)) b: z.infer<typeof integrationStatusSchema>) {
    return this.applyMessageStatus(b.messageId, b.status, b.error, 'message.status');
  }

  /** Unified Lead webhook receiver: accepts webhook.test, delivery status events, and opt-out events. */
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Body() raw: unknown, @Req() req?: Request) {
    const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
    const event = String(body.event ?? body.type ?? '').trim().toLowerCase();
    const localMessageId =
      typeof (data.localMessageId ?? data.clientRef ?? body.localMessageId ?? body.clientRef) === 'string'
        ? String(data.localMessageId ?? data.clientRef ?? body.localMessageId ?? body.clientRef).trim()
        : null;
    const correlationId =
      typeof (data.correlationId ?? body.correlationId) === 'string'
        ? String(data.correlationId ?? body.correlationId).trim()
        : (req?.get?.('x-correlation-id') ?? req?.get?.('x-request-id') ?? null);
    const errObj = data.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : null;
    const providerErrorCode =
      data.errorCode ?? data.code ?? errObj?.code ?? body.errorCode ?? null;
    const rawErrMsg =
      typeof data.error === 'string'
        ? data.error
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof data.reason === 'string'
            ? data.reason
            : undefined;

    if (event === 'webhook.test' || event === 'test' || event === 'ping') {
      this.log.log(JSON.stringify({ event: 'whatsapp.webhook.test', timestamp: new Date().toISOString(), correlationId, status: 'VERIFIED' }));
      await this.audit.log(null, 'whatsapp.webhook', 'WhatsAppConnection', '1', {
        ok: true,
        event: 'webhook.test',
        status: 'VERIFIED',
        correlationId,
        detail: 'Lead webhook.test verified',
      });
      return { ok: true, event: 'webhook.test', receivedAt: new Date().toISOString() };
    }

    const mappedFromEvent = event.startsWith('message.') ? event.slice('message.'.length) : undefined;
    const rawStatus = String(data.status ?? mappedFromEvent ?? '').trim().toLowerCase();
    const rawMessageId = typeof (data.messageId ?? data.id) === 'string' ? String(data.messageId ?? data.id).trim() : '';
    const parsedStatus = integrationStatusSchema.safeParse({
      messageId: rawMessageId,
      status: rawStatus,
      error: rawErrMsg,
      timestamp: typeof (data.timestamp ?? body.timestamp) === 'string' ? (data.timestamp ?? body.timestamp) : undefined,
    });
    if (parsedStatus.success) {
      return this.applyMessageStatus(
        parsedStatus.data.messageId,
        parsedStatus.data.status,
        parsedStatus.data.error,
        event || 'message.status',
        { localMessageId, correlationId, providerErrorCode: providerErrorCode !== null ? String(providerErrorCode) : null },
      );
    }

    if (event === 'opt.out' || event === 'contact.opt_out' || typeof data.phone === 'string') {
      const parsedOpt = integrationOptOutSchema.safeParse({
        phone: data.phone,
        reason: typeof data.reason === 'string' ? data.reason : undefined,
      });
      if (parsedOpt.success) {
        const res = await this.applyOptOut(parsedOpt.data.phone, parsedOpt.data.reason);
        await this.audit.log(null, 'whatsapp.webhook', 'WhatsAppConnection', '1', {
          ok: true,
          event: event || 'opt.out',
          status: 'OPT_OUT',
          correlationId,
          detail: `Opt-out processed (known=${res.known})`,
        });
        return res;
      }
    }

    this.log.warn(
      JSON.stringify({
        event: 'whatsapp.webhook.invalid_payload',
        timestamp: new Date().toISOString(),
        webhookEvent: event || 'unknown',
        messageId: rawMessageId || null,
        localMessageId,
        correlationId,
        rejectionReason: 'Unsupported or invalid Lead webhook payload',
      }),
    );
    await this.audit.log(null, 'whatsapp.webhook_error', 'WhatsAppConnection', '1', {
      ok: false,
      event: event || 'unknown',
      messageId: rawMessageId || null,
      localMessageId,
      correlationId,
      error: 'Unsupported or invalid webhook payload',
    });
    throw appError(400, 'VALIDATION', 'Unsupported or invalid Lead webhook payload');
  }

  private async applyOptOut(rawPhone: string, reason?: string) {
    const phone = normalisePhone(rawPhone);
    if (!phone) throw appError(400, 'VALIDATION', 'Invalid phone number', { fieldErrors: { phone: ['Use 919876543210 or 9876543210'] } });
    const c = await this.prisma.customer.findUnique({ where: { phone } });
    if (!c) return { ok: true, known: false };
    if (!c.marketingOptOutAt || c.marketingOptIn) {
      await this.prisma.customer.update({ where: { id: c.id }, data: { marketingOptIn: false, marketingOptOutAt: new Date(), marketingSource: 'WHATSAPP_STOP' } });
      await this.prisma.campaignRecipient.updateMany({ where: { customerId: c.id, status: 'PENDING' }, data: { status: 'SKIPPED', error: 'Customer opted out' } });
      await this.audit.log(null, 'marketing.optout', 'Customer', c.id, { source: 'integration', reason: reason ?? null });
    }
    return { ok: true, known: true };
  }

  private async applyMessageStatus(
    messageId: string,
    status: 'sent' | 'delivered' | 'read' | 'failed',
    error?: string,
    eventName = 'message.status',
    meta?: { localMessageId?: string | null; correlationId?: string | null; providerErrorCode?: string | null },
  ) {
    const r = await this.prisma.campaignRecipient.findUnique({ where: { providerMessageId: messageId } });
    let applied = false;
    if (r) {
      const next = ({ sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' } as const)[status];
      applied = next === 'FAILED' ? RANK[r.status] < RANK.DELIVERED : RANK[next] > RANK[r.status];
      if (applied) {
        await this.prisma.campaignRecipient.update({ where: { id: r.id }, data: { status: next, ...(next === 'FAILED' ? { error: error ?? 'Failed' } : {}) } });
      }
    }
    const logPayload = {
      event: `whatsapp.webhook.${status}`,
      timestamp: new Date().toISOString(),
      webhookEvent: eventName,
      status: status.toUpperCase(),
      messageId,
      localMessageId: meta?.localMessageId ?? null,
      correlationId: meta?.correlationId ?? null,
      providerErrorCode: meta?.providerErrorCode ?? null,
      rejectionReason: error ? error.slice(0, 180) : null,
      knownCampaignRecipient: Boolean(r),
      applied,
    };
    if (status === 'failed') this.log.error(JSON.stringify(logPayload));
    else this.log.log(JSON.stringify(logPayload));

    await this.audit.log(null, 'whatsapp.webhook', 'WhatsAppConnection', '1', {
      ok: status !== 'failed',
      event: eventName,
      status: status.toUpperCase(),
      messageId,
      localMessageId: meta?.localMessageId ?? null,
      correlationId: meta?.correlationId ?? null,
      providerErrorCode: meta?.providerErrorCode ?? null,
      detail: error ? `Failed: ${error.slice(0, 180)}` : `Status ${status} (known=${Boolean(r)}, applied=${applied})`,
    });
    return { ok: true, known: Boolean(r), applied };
  }
}

/** Owner manages API keys. The full key is shown once at creation; only its hash is stored. */
@Controller('admin/integrations/keys')
@UseGuards(StaffGuard)
@Perm('integrations.manage')
export class ApiKeysController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  private dto(k: { id: string; name: string; prefix: string; createdAt: Date; lastUsedAt: Date | null; revokedAt: Date | null }): ApiKeyDto {
    return { id: k.id, name: k.name, prefix: k.prefix, createdAt: k.createdAt.toISOString(), lastUsedAt: iso(k.lastUsedAt), revokedAt: iso(k.revokedAt) };
  }

  @Get()
  async list() {
    return (await this.prisma.integrationApiKey.findMany({ orderBy: { createdAt: 'desc' } })).map((k) => this.dto(k));
  }

  @Post()
  async create(@Body(new ZodPipe(apiKeyCreateSchema)) b: { name: string }, @CurrentStaff() s: StaffPrincipal) {
    const secret = `lfc_live_${randomBytes(24).toString('base64url')}`;
    const k = await this.prisma.integrationApiKey.create({ data: { name: b.name, prefix: secret.slice(0, 13), keyHash: sha256(secret), createdById: s.id } });
    await this.audit.log(s.id, 'apikey.create', 'IntegrationApiKey', k.id, { name: k.name });
    return { ...this.dto(k), secret };
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    const r = await this.prisma.integrationApiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (r.count !== 1) throw appError(404, 'NOT_FOUND', 'Key not found or already revoked');
    await this.audit.log(s.id, 'apikey.revoke', 'IntegrationApiKey', id);
  }
}
