import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, type Campaign, type CampaignRecipient, type RecipientStatus } from '@prisma/client';
import {
  maskPhone,
  RECIPIENT_STATUSES,
  toWaId,
  type AudienceFilter,
  type CampaignDto,
  type CampaignInput,
  type CampaignRecipientDto,
  type Paged,
} from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { appError, notFound } from '../../common/errors';
import { iso } from '../../common/util';
import { SettingsService } from '../settings/settings';
import { AudienceService } from './audience.service';
import { ConnectionService } from './connection.service';
import { ProviderError, type MessagingPort } from './providers';

type Variable = { source: 'NAME' | 'SHOP_NAME' | 'STATIC'; value: string };

/** Hour of day in shop time (IST). */
const istHour = (d = new Date()) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }).format(d)) % 24;

@Injectable()
export class CampaignsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Campaigns');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly audience: AudienceService,
    private readonly connection: ConnectionService,
    private readonly settings: SettingsService,
  ) {}

  // ---------------- CRUD ----------------

  private async counts(ids: string[]) {
    const rows = await this.prisma.campaignRecipient.groupBy({ by: ['campaignId', 'status'], where: { campaignId: { in: ids } }, _count: { _all: true } });
    const m = new Map<string, CampaignDto['counts']>();
    for (const id of ids) m.set(id, { total: 0, ...Object.fromEntries(RECIPIENT_STATUSES.map((s) => [s, 0])) } as CampaignDto['counts']);
    for (const r of rows) {
      const c = m.get(r.campaignId)!;
      c[r.status] = r._count._all;
      c.total += r._count._all;
    }
    return m;
  }

  private toDto(c: Campaign, counts: CampaignDto['counts']): CampaignDto {
    return {
      id: c.id,
      name: c.name,
      status: c.status,
      audience: c.audience as AudienceFilter,
      templateName: c.templateName,
      templateLanguage: c.templateLanguage,
      variables: c.variables as Variable[],
      headerImageUrl: c.headerImageUrl,
      scheduledAt: iso(c.scheduledAt),
      startedAt: iso(c.startedAt),
      completedAt: iso(c.completedAt),
      createdAt: c.createdAt.toISOString(),
      lastError: c.lastError,
      counts,
    };
  }

  async list(): Promise<CampaignDto[]> {
    const rows = await this.prisma.campaign.findMany({ orderBy: { createdAt: 'desc' }, take: 100 });
    const counts = await this.counts(rows.map((r) => r.id));
    return rows.map((r) => this.toDto(r, counts.get(r.id)!));
  }

  async get(id: string): Promise<CampaignDto> {
    const c = await this.prisma.campaign.findUnique({ where: { id } });
    if (!c) throw notFound('Campaign');
    return this.toDto(c, (await this.counts([id])).get(id)!);
  }

  private data(input: CampaignInput) {
    return {
      name: input.name,
      audience: input.audience as Prisma.InputJsonValue,
      templateName: input.templateName,
      templateLanguage: input.templateLanguage,
      variables: input.variables as Prisma.InputJsonValue,
      headerImageUrl: input.headerImageUrl || null,
    };
  }

  async create(input: CampaignInput, actorId: string) {
    const c = await this.prisma.campaign.create({ data: { ...this.data(input), createdById: actorId } });
    await this.audit.log(actorId, 'campaign.create', 'Campaign', c.id, { name: c.name });
    return this.get(c.id);
  }

  async update(id: string, input: CampaignInput, actorId: string) {
    const c = await this.prisma.campaign.findUnique({ where: { id } });
    if (!c) throw notFound('Campaign');
    if (c.status !== 'DRAFT') throw appError(409, 'NOT_DRAFT', 'Only draft campaigns can be edited');
    await this.prisma.campaign.update({ where: { id }, data: this.data(input) });
    await this.audit.log(actorId, 'campaign.update', 'Campaign', id);
    return this.get(id);
  }

  async remove(id: string, actorId: string) {
    const r = await this.prisma.campaign.deleteMany({ where: { id, status: 'DRAFT' } });
    if (r.count !== 1) throw appError(409, 'NOT_DRAFT', 'Only draft campaigns can be deleted; cancel it instead');
    await this.audit.log(actorId, 'campaign.delete', 'Campaign', id);
  }

  /** DRAFT → SCHEDULED. Sending starts at scheduledAt (or now), within the allowed sending hours. */
  async schedule(id: string, scheduledAt: string | null | undefined, actorId: string) {
    const when = scheduledAt ? new Date(scheduledAt) : new Date();
    if (scheduledAt && when.getTime() < Date.now() - 60_000) throw appError(400, 'VALIDATION', 'Schedule time is in the past', { fieldErrors: { scheduledAt: ['Choose a future time'] } });
    await this.connection.port(); // fail early if WhatsApp is not connected
    const r = await this.prisma.campaign.updateMany({ where: { id, status: 'DRAFT' }, data: { status: 'SCHEDULED', scheduledAt: when, lastError: null } });
    if (r.count !== 1) throw appError(409, 'NOT_DRAFT', 'Only draft campaigns can be scheduled');
    await this.audit.log(actorId, 'campaign.schedule', 'Campaign', id, { scheduledAt: when.toISOString() });
    setTimeout(() => void this.tick(), 500);
    return this.get(id);
  }

  private async transition(id: string, from: Campaign['status'][], to: Campaign['status'], actorId: string, action: string, extra: Prisma.CampaignUpdateManyMutationInput = {}) {
    const r = await this.prisma.campaign.updateMany({ where: { id, status: { in: from } }, data: { status: to, ...extra } });
    if (r.count !== 1) throw appError(409, 'INVALID_STATE', `This campaign cannot be ${action} now`);
    await this.audit.log(actorId, `campaign.${action}`, 'Campaign', id);
    if (to === 'SENDING') setTimeout(() => void this.tick(), 500);
    return this.get(id);
  }

  pause = (id: string, a: string) => this.transition(id, ['SENDING', 'SCHEDULED'], 'PAUSED', a, 'paused');
  resume = (id: string, a: string) => this.transition(id, ['PAUSED'], 'SENDING', a, 'resumed', { lastError: null });
  async cancel(id: string, actorId: string) {
    const c = await this.transition(id, ['SCHEDULED', 'SENDING', 'PAUSED'], 'CANCELLED', actorId, 'cancelled', { completedAt: new Date() });
    await this.prisma.campaignRecipient.updateMany({ where: { campaignId: id, status: 'PENDING' }, data: { status: 'SKIPPED', error: 'Campaign cancelled' } });
    return c;
  }

  /** Re-queue failed recipients (e.g. after fixing the connection). */
  async retryFailed(id: string, actorId: string) {
    const c = await this.prisma.campaign.findUnique({ where: { id } });
    if (!c) throw notFound('Campaign');
    if (c.status === 'CANCELLED' || c.status === 'DRAFT') throw appError(409, 'INVALID_STATE', 'Nothing to retry');
    const r = await this.prisma.campaignRecipient.updateMany({ where: { campaignId: id, status: 'FAILED' }, data: { status: 'PENDING', error: null } });
    if (r.count) await this.prisma.campaign.update({ where: { id }, data: { status: 'SENDING', completedAt: null, lastError: null } });
    await this.audit.log(actorId, 'campaign.retry', 'Campaign', id, { requeued: r.count });
    setTimeout(() => void this.tick(), 500);
    return this.get(id);
  }

  async recipients(id: string, status: RecipientStatus | undefined, page: number, pageSize: number): Promise<Paged<CampaignRecipientDto>> {
    const where: Prisma.CampaignRecipientWhereInput = { campaignId: id, ...(status ? { status } : {}) };
    const [total, rows] = await Promise.all([
      this.prisma.campaignRecipient.count({ where }),
      this.prisma.campaignRecipient.findMany({ where, orderBy: { updatedAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize, include: { customer: { select: { name: true } } } }),
    ]);
    return {
      total,
      page,
      pageSize,
      items: rows.map((r) => ({ id: r.id, name: r.customer.name, phoneMasked: maskPhone(r.phone), status: r.status, error: r.error, sentAt: iso(r.sentAt), updatedAt: r.updatedAt.toISOString() })),
    };
  }

  // ---------------- Sending ----------------

  private async params(c: Campaign, name: string | null): Promise<string[]> {
    const shop = (await this.settings.getRow()).shopName;
    return (c.variables as Variable[]).map((v) => {
      const out = v.source === 'NAME' ? name?.trim() || v.value || 'there' : v.source === 'SHOP_NAME' ? shop : v.value;
      return out.trim() || '-'; // WhatsApp rejects empty parameters
    });
  }

  /** Sends the campaign's template to one number (admin's own) before launching. Not stored as a recipient. */
  async testSend(id: string, phone: string, actorId: string) {
    const c = await this.prisma.campaign.findUnique({ where: { id } });
    if (!c) throw notFound('Campaign');
    const port = await this.connection.port();
    try {
      const r = await port.sendTemplate({
        to: toWaId(phone),
        template: c.templateName,
        language: c.templateLanguage,
        bodyParams: await this.params(c, 'Test'),
        headerImageUrl: c.headerImageUrl,
        clientRef: `test_${c.id}_${Date.now()}`,
      });
      await this.audit.log(actorId, 'campaign.test', 'Campaign', id, { to: maskPhone(phone) });
      return { ok: true, messageId: r.messageId };
    } catch (e) {
      if (e instanceof ProviderError) throw appError(502, 'PROVIDER_ERROR', `WhatsApp service: ${e.message}`);
      throw e;
    }
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), 5000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** One scheduler step: start due campaigns, then send a rate-limited batch. Single-process lock. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const conn = await this.connection.getRow();
      if (conn.provider === 'NONE') return;
      const h = istHour();
      if (h < conn.sendWindowStartHour || h >= conn.sendWindowEndHour) return; // quiet hours: wait

      const due = await this.prisma.campaign.findMany({ where: { status: 'SCHEDULED', scheduledAt: { lte: new Date() } }, orderBy: { scheduledAt: 'asc' } });
      for (const c of due) await this.start(c);

      const sending = await this.prisma.campaign.findFirst({ where: { status: 'SENDING' }, orderBy: { startedAt: 'asc' } });
      if (sending) await this.sendBatch(sending, conn.sendRatePerSecond);
    } catch (e) {
      this.log.error(`Campaign tick failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async start(c: Campaign) {
    const members = await this.audience.resolve(c.audience as AudienceFilter);
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.campaign.updateMany({ where: { id: c.id, status: 'SCHEDULED' }, data: { status: 'SENDING', startedAt: new Date() } });
      if (r.count !== 1) return;
      if (members.length) {
        await tx.campaignRecipient.createMany({
          data: members.map((m) => ({ campaignId: c.id, customerId: m.customerId, phone: m.phone })),
          skipDuplicates: true,
        });
      } else {
        await tx.campaign.update({ where: { id: c.id }, data: { status: 'COMPLETED', completedAt: new Date(), lastError: 'No opted-in customers matched this audience' } });
      }
    });
    this.log.log(`Campaign "${c.name}" started with ${members.length} recipients`);
  }

  private async sendBatch(c: Campaign, ratePerSecond: number) {
    let port: MessagingPort;
    try {
      port = await this.connection.port();
    } catch (e) {
      await this.prisma.campaign.update({ where: { id: c.id }, data: { status: 'PAUSED', lastError: (e as Error).message } });
      return;
    }
    const batch = await this.prisma.campaignRecipient.findMany({
      where: { campaignId: c.id, status: 'PENDING' },
      take: ratePerSecond * 4,
      include: { customer: { select: { name: true, marketingOptIn: true, marketingOptOutAt: true } } },
    });
    if (!batch.length) {
      await this.prisma.campaign.updateMany({ where: { id: c.id, status: 'SENDING' }, data: { status: 'COMPLETED', completedAt: new Date() } });
      this.log.log(`Campaign "${c.name}" completed`);
      return;
    }
    const gap = Math.ceil(1000 / ratePerSecond);
    let consecutiveFailures = 0;
    for (const [i, r] of batch.entries()) {
      if (i % 10 === 0 && i > 0) {
        const fresh = await this.prisma.campaign.findUnique({ where: { id: c.id }, select: { status: true } });
        if (fresh?.status !== 'SENDING') return; // paused/cancelled meanwhile
      }
      // Consent is re-checked at send time: an opt-out after scheduling always wins.
      if (!r.customer.marketingOptIn || r.customer.marketingOptOutAt) {
        await this.mark(r, 'SKIPPED', { error: 'Customer opted out' });
        continue;
      }
      try {
        const sent = await port.sendTemplate({
          to: toWaId(r.phone),
          template: c.templateName,
          language: c.templateLanguage,
          bodyParams: await this.params(c, r.customer.name),
          headerImageUrl: c.headerImageUrl,
          clientRef: r.id,
        });
        await this.mark(r, 'SENT', { providerMessageId: sent.messageId, sentAt: new Date() });
        consecutiveFailures = 0;
      } catch (e) {
        const msg = (e as Error).message.slice(0, 300);
        await this.mark(r, 'FAILED', { error: msg });
        // Repeated failures usually mean a connection/template problem: pause instead of burning the list.
        if (++consecutiveFailures >= 5) {
          await this.prisma.campaign.update({ where: { id: c.id }, data: { status: 'PAUSED', lastError: `Paused after repeated failures: ${msg}` } });
          this.log.warn(`Campaign "${c.name}" paused: ${msg}`);
          return;
        }
      }
      await new Promise((res) => setTimeout(res, gap));
    }
  }

  private mark(r: CampaignRecipient, status: RecipientStatus, data: Prisma.CampaignRecipientUpdateManyMutationInput) {
    return this.prisma.campaignRecipient.updateMany({ where: { id: r.id, status: 'PENDING' }, data: { status, ...data } });
  }
}
