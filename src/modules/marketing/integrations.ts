import { Body, CanActivate, Controller, Delete, ExecutionContext, Get, HttpCode, Injectable, Param, Post, Query, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { randomBytes } from 'node:crypto';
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

type KeyedRequest = Request & { apiKeyId?: string };

/** Authorization: Bearer lfc_live_… (created in Marketing → WhatsApp connection). */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<KeyedRequest>();
    const raw = req.get('authorization')?.replace(/^Bearer\s+/i, '').trim();
    if (!raw?.startsWith('lfc_live_')) throw appError(401, 'UNAUTHENTICATED', 'Missing or invalid API key');
    const key = await this.prisma.integrationApiKey.findUnique({ where: { keyHash: sha256(raw) } });
    if (!key || key.revokedAt) throw appError(401, 'UNAUTHENTICATED', 'Missing or invalid API key');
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
    const phone = normalisePhone(b.phone);
    if (!phone) throw appError(400, 'VALIDATION', 'Invalid phone number', { fieldErrors: { phone: ['Use 919876543210 or 9876543210'] } });
    const c = await this.prisma.customer.findUnique({ where: { phone } });
    if (!c) return { ok: true, known: false };
    if (!c.marketingOptOutAt || c.marketingOptIn) {
      await this.prisma.customer.update({ where: { id: c.id }, data: { marketingOptIn: false, marketingOptOutAt: new Date(), marketingSource: 'WHATSAPP_STOP' } });
      await this.prisma.campaignRecipient.updateMany({ where: { customerId: c.id, status: 'PENDING' }, data: { status: 'SKIPPED', error: 'Customer opted out' } });
      await this.audit.log(null, 'marketing.optout', 'Customer', c.id, { source: 'integration', reason: b.reason ?? null });
    }
    return { ok: true, known: true };
  }

  /** Delivery receipts for campaign messages (sent → delivered → read, or failed). Out-of-order safe. */
  @Post('message-status')
  @HttpCode(200)
  async status(@Body(new ZodPipe(integrationStatusSchema)) b: z.infer<typeof integrationStatusSchema>) {
    const r = await this.prisma.campaignRecipient.findUnique({ where: { providerMessageId: b.messageId } });
    if (!r) return { ok: true, known: false };
    const next = ({ sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' } as const)[b.status];
    const allowed = next === 'FAILED' ? RANK[r.status] < RANK.DELIVERED : RANK[next] > RANK[r.status];
    if (allowed) {
      await this.prisma.campaignRecipient.update({ where: { id: r.id }, data: { status: next, ...(next === 'FAILED' ? { error: b.error ?? 'Failed' } : {}) } });
    }
    return { ok: true, known: true, applied: allowed };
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
