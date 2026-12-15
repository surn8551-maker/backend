import {
  Body,
  Controller,
  Get,
  Global,
  HttpCode,
  Injectable,
  Logger,
  Module,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { Branch, BranchPrinter, PrintJob } from '@prisma/client';
import {
  branchPrinterConfigSchema,
  defaultPrintableWidth,
  inferPaperPreset,
  PAPER_PRESETS,
  printerHeartbeatSchema,
  printJobClaimSchema,
  printJobFailSchema,
  type BranchPrinterConfigInput,
  type BranchPrinterDto,
  type PaperPreset,
  type PrinterHeartbeatInput,
  type PrintersOverviewDto,
  type PrintJobDto,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { assertBranchAccess, branchWhere, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { encryptSecret } from '../../common/crypto';
import { appError, notFound } from '../../common/errors';
import { iso } from '../../common/util';
import { ZodPipe } from '../../common/zod.pipe';

const AUTO_PRINT_WINDOW_MS = 2 * 60 * 60 * 1000;
const STALE_CLAIM_MS = 60_000;

const testKotSchema = z.object({
  ok: z.boolean().default(true),
  error: z.string().trim().max(300).nullable().optional(),
});

function toPrinterDto(b: Branch, p: BranchPrinter | null): BranchPrinterDto {
  const paperWidth = p?.paperWidth ?? 80;
  const printableWidthMm = p?.printableWidthMm ?? defaultPrintableWidth(paperWidth);
  const rawPreset = p?.paperPreset;
  const paperPreset: PaperPreset =
    rawPreset && (PAPER_PRESETS as readonly string[]).includes(rawPreset)
      ? (rawPreset as PaperPreset)
      : inferPaperPreset(paperWidth, printableWidthMm);

  return {
    id: p?.id ?? `pending_${b.id}`,
    branchId: b.id,
    branchCode: b.code,
    branchName: b.name,
    name: p?.name ?? 'Kitchen Printer',
    enabled: p?.enabled ?? false,
    connectionType: p?.connectionType ?? 'BROWSER',
    transport: p?.transport ?? 'BROWSER_DIALOG',
    connectorUrl: p?.connectorUrl ?? '',
    hasConnectorToken: Boolean(p?.connectorTokenEnc),
    lanHost: p?.lanHost ?? '',
    lanPort: p?.lanPort ?? 9100,
    deviceName: p?.deviceName ?? '',
    paperPreset,
    paperWidth,
    printableWidthMm,
    autoPrintKot: p?.autoPrintKot ?? true,
    status: p?.status ?? 'UNKNOWN',
    lastSeenAt: iso(p?.lastSeenAt),
    lastTestAt: iso(p?.lastTestAt),
    lastTestOk: p?.lastTestOk ?? null,
    lastError: p?.lastError ?? null,
    updatedAt: (p?.updatedAt ?? b.updatedAt).toISOString(),
  };
}

function toJobDto(j: PrintJob & { order?: { orderNo: number } | null }): PrintJobDto {
  return {
    id: j.id,
    orderId: j.orderId,
    orderNo: j.order?.orderNo ?? null,
    branchId: j.branchId,
    kind: j.kind,
    status: j.status,
    attempts: j.attempts,
    claimedByDevice: j.claimedByDevice,
    claimedAt: iso(j.claimedAt),
    printedAt: iso(j.printedAt),
    failedAt: iso(j.failedAt),
    lastError: j.lastError,
    createdAt: j.createdAt.toISOString(),
  };
}

@Injectable()
export class PrintingService {
  private readonly log = new Logger('Printing');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async overview(branchIds?: string[]): Promise<PrintersOverviewDto> {
    const whereBranch = branchIds ? { id: { in: branchIds } } : { active: true };
    const [branches, printers, jobs] = await Promise.all([
      this.prisma.branch.findMany({ where: whereBranch, orderBy: [{ isMain: 'desc' }, { name: 'asc' }] }),
      this.prisma.branchPrinter.findMany({ where: branchIds ? { branchId: { in: branchIds } } : {} }),
      this.prisma.printJob.findMany({
        where: branchIds ? { branchId: { in: branchIds } } : {},
        orderBy: { createdAt: 'desc' },
        take: 25,
        include: { order: { select: { orderNo: true } } },
      }),
    ]);
    const printerByBranch = new Map(printers.map((p) => [p.branchId, p]));
    return {
      printers: branches.map((b) => toPrinterDto(b, printerByBranch.get(b.id) ?? null)),
      recentJobs: jobs.map(toJobDto),
    };
  }

  async savePrinter(branchId: string, input: BranchPrinterConfigInput, actorId: string): Promise<BranchPrinterDto> {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw notFound('Branch');

    const row = await this.prisma.branchPrinter.upsert({
      where: { branchId },
      create: {
        branchId,
        name: input.name,
        enabled: input.enabled,
        connectionType: input.connectionType,
        transport: input.transport,
        connectorUrl: input.connectorUrl ?? '',
        ...(input.connectorToken ? { connectorTokenEnc: encryptSecret(input.connectorToken) } : {}),
        lanHost: input.lanHost ?? '',
        lanPort: input.lanPort,
        deviceName: input.deviceName ?? '',
        paperPreset: input.paperPreset,
        paperWidth: input.paperWidth,
        printableWidthMm: input.printableWidthMm,
        autoPrintKot: input.autoPrintKot,
        updatedById: actorId,
      },
      update: {
        name: input.name,
        enabled: input.enabled,
        connectionType: input.connectionType,
        transport: input.transport,
        connectorUrl: input.connectorUrl ?? '',
        ...(input.connectorToken ? { connectorTokenEnc: encryptSecret(input.connectorToken) } : {}),
        lanHost: input.lanHost ?? '',
        lanPort: input.lanPort,
        deviceName: input.deviceName ?? '',
        paperPreset: input.paperPreset,
        paperWidth: input.paperWidth,
        printableWidthMm: input.printableWidthMm,
        autoPrintKot: input.autoPrintKot,
        updatedById: actorId,
      },
    });
    await this.audit.log(actorId, 'printer.config', 'BranchPrinter', row.id, {
      branchId,
      enabled: row.enabled,
      connectionType: row.connectionType,
      transport: row.transport,
    });
    return toPrinterDto(branch, row);
  }

  async recordHeartbeat(branchId: string, input: PrinterHeartbeatInput): Promise<BranchPrinterDto> {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw notFound('Branch');
    const row = await this.prisma.branchPrinter.upsert({
      where: { branchId },
      create: {
        branchId,
        status: input.status,
        lastSeenAt: new Date(),
        lastError: input.lastError ?? null,
      },
      update: {
        status: input.status,
        lastSeenAt: new Date(),
        lastError: input.lastError ?? null,
      },
    });
    return toPrinterDto(branch, row);
  }

  async recordTestKot(branchId: string, actorId: string, ok: boolean, error?: string | null): Promise<BranchPrinterDto> {
    const branch = await this.prisma.branch.findUnique({ where: { id: branchId } });
    if (!branch) throw notFound('Branch');
    const now = new Date();
    const cleanErr = ok ? null : (error?.trim() || 'Test KOT failed').slice(0, 300);

    const printer = await this.prisma.branchPrinter.upsert({
      where: { branchId },
      create: {
        branchId,
        status: ok ? 'ONLINE' : 'ERROR',
        lastSeenAt: ok ? now : null,
        lastTestAt: now,
        lastTestOk: ok,
        lastError: cleanErr,
        updatedById: actorId,
      },
      update: {
        status: ok ? 'ONLINE' : 'ERROR',
        ...(ok ? { lastSeenAt: now } : {}),
        lastTestAt: now,
        lastTestOk: ok,
        lastError: cleanErr,
        updatedById: actorId,
      },
    });

    await this.prisma.printJob.create({
      data: {
        orderId: null,
        branchId,
        printerId: printer.id,
        kind: 'TEST_KOT',
        status: ok ? 'PRINTED' : 'FAILED',
        attempts: 1,
        printedAt: ok ? now : null,
        failedAt: ok ? null : now,
        lastError: cleanErr,
      },
    });

    await this.audit.log(actorId, 'printer.test_kot', 'BranchPrinter', printer.id, { branchId, ok, error: cleanErr });
    return toPrinterDto(branch, printer);
  }

  /** Idempotently queues one KOT print job when a real order is confirmed PAID. */
  async enqueueKotForPaidOrder(orderId: string, branchId: string): Promise<void> {
    try {
      const printer = await this.prisma.branchPrinter.findUnique({ where: { branchId }, select: { id: true } });
      await this.prisma.printJob.createMany({
        data: [
          {
            orderId,
            branchId,
            printerId: printer?.id ?? null,
            kind: 'KOT',
            status: 'PENDING',
          },
        ],
        skipDuplicates: true,
      });
    } catch (e) {
      this.log.error(`Failed to enqueue KOT job for order ${orderId}: ${(e as Error).message}`);
    }
  }

  /**
   * Atomically claims a KOT print job for a recently paid, non-demo order.
   * Guarantees duplicate prevention: once PRINTED or actively CLAIMED, subsequent claims return claimed: false.
   */
  async claimKotJob(
    orderId: string,
    branchIds?: string[],
    deviceName?: string,
  ): Promise<{ claimed: boolean; jobId?: string }> {
    const order = await this.prisma.order.findFirst({
      where: {
        id: orderId,
        ...branchWhere(branchIds),
        customer: { phone: { not: { startsWith: 'demo:' } } },
        paymentStatus: 'PAID',
        printedAt: null,
        paidAt: { gte: new Date(Date.now() - AUTO_PRINT_WINDOW_MS) },
      },
      select: { id: true, branchId: true },
    });
    if (!order) return { claimed: false };

    await this.enqueueKotForPaidOrder(order.id, order.branchId);

    const now = new Date();
    const staleBefore = new Date(now.getTime() - STALE_CLAIM_MS);
    const updated = await this.prisma.printJob.updateMany({
      where: {
        orderId: order.id,
        kind: 'KOT',
        OR: [{ status: 'PENDING' }, { status: 'CLAIMED', claimedAt: { lt: staleBefore } }],
      },
      data: {
        status: 'CLAIMED',
        attempts: { increment: 1 },
        claimedByDevice: deviceName?.slice(0, 80) || 'web-station',
        claimedAt: now,
      },
    });
    if (updated.count !== 1) return { claimed: false };

    const job = await this.prisma.printJob.findUnique({
      where: { orderId_kind: { orderId: order.id, kind: 'KOT' } },
      select: { id: true },
    });
    return { claimed: true, ...(job ? { jobId: job.id } : {}) };
  }

  async completeJob(jobId: string, branchIds?: string[]): Promise<PrintJobDto> {
    const job = await this.prisma.printJob.findFirst({
      where: { id: jobId, ...branchWhere(branchIds) },
      include: { order: { select: { orderNo: true } } },
    });
    if (!job) throw notFound('PrintJob');
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.printJob.update({
        where: { id: job.id },
        data: { status: 'PRINTED', printedAt: now, lastError: null },
        include: { order: { select: { orderNo: true } } },
      });
      if (job.orderId) {
        await tx.order.updateMany({
          where: { id: job.orderId, printedAt: null },
          data: { printedAt: now },
        });
      }
      await tx.branchPrinter.updateMany({
        where: { branchId: job.branchId },
        data: { status: 'ONLINE', lastSeenAt: now, lastError: null },
      });
      return next;
    });
    return toJobDto(updated);
  }

  async failJob(jobId: string, error: string, branchIds?: string[]): Promise<PrintJobDto> {
    const job = await this.prisma.printJob.findFirst({
      where: { id: jobId, ...branchWhere(branchIds) },
    });
    if (!job) throw notFound('PrintJob');
    if (job.status === 'PRINTED') {
      throw appError(409, 'ALREADY_PRINTED', 'Cannot fail an already printed KOT job');
    }
    const now = new Date();
    const cleanErr = error.trim().slice(0, 300);
    const [updated] = await this.prisma.$transaction([
      this.prisma.printJob.update({
        where: { id: job.id },
        data: { status: 'FAILED', failedAt: now, lastError: cleanErr },
        include: { order: { select: { orderNo: true } } },
      }),
      this.prisma.branchPrinter.updateMany({
        where: { branchId: job.branchId },
        data: { status: 'ERROR', lastError: cleanErr },
      }),
    ]);
    return toJobDto(updated);
  }

  /** Safe retry: only FAILED jobs can be re-queued to PENDING; PRINTED jobs are never duplicated. */
  async retryJob(jobId: string, branchIds?: string[]): Promise<PrintJobDto> {
    const job = await this.prisma.printJob.findFirst({
      where: { id: jobId, ...branchWhere(branchIds) },
    });
    if (!job) throw notFound('PrintJob');
    if (job.status !== 'FAILED') {
      throw appError(409, 'INVALID_STATE', 'Only failed print jobs can be retried');
    }
    const updated = await this.prisma.printJob.update({
      where: { id: job.id },
      data: { status: 'PENDING', failedAt: null, lastError: null },
      include: { order: { select: { orderNo: true } } },
    });
    return toJobDto(updated);
  }
}

@Controller('admin/printers')
@UseGuards(StaffGuard)
export class PrintingController {
  constructor(private readonly printing: PrintingService) {}

  @Get()
  @Perm('orders.kitchen', 'orders.payment', 'settings.manage')
  overview(@Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    const ids = s.role === 'OWNER' ? (branchId ? [branchId] : undefined) : branchId ? (assertBranchAccess(s, branchId), [branchId]) : s.branches.map((b) => b.id);
    return this.printing.overview(ids);
  }

  @Put(':branchId')
  @Perm('settings.manage', 'orders.kitchen')
  save(
    @Param('branchId') branchId: string,
    @Body(new ZodPipe(branchPrinterConfigSchema)) body: BranchPrinterConfigInput,
    @CurrentStaff() s: StaffPrincipal,
  ) {
    assertBranchAccess(s, branchId);
    return this.printing.savePrinter(branchId, body, s.id);
  }

  @Post(':branchId/heartbeat')
  @HttpCode(200)
  @Perm('orders.kitchen', 'orders.payment', 'settings.manage')
  heartbeat(
    @Param('branchId') branchId: string,
    @Body(new ZodPipe(printerHeartbeatSchema)) body: PrinterHeartbeatInput,
    @CurrentStaff() s: StaffPrincipal,
  ) {
    assertBranchAccess(s, branchId);
    return this.printing.recordHeartbeat(branchId, body);
  }

  @Post(':branchId/test-kot')
  @HttpCode(200)
  @Perm('orders.kitchen', 'orders.payment', 'settings.manage')
  testKot(
    @Param('branchId') branchId: string,
    @Body(new ZodPipe(testKotSchema)) body: z.infer<typeof testKotSchema>,
    @CurrentStaff() s: StaffPrincipal,
  ) {
    assertBranchAccess(s, branchId);
    return this.printing.recordTestKot(branchId, s.id, body.ok, body.error);
  }

  @Post('orders/:orderId/claim')
  @HttpCode(200)
  @Perm('orders.kitchen', 'orders.payment', 'orders.view')
  claim(
    @Param('orderId') orderId: string,
    @Body(new ZodPipe(printJobClaimSchema)) body: z.infer<typeof printJobClaimSchema>,
    @CurrentStaff() s: StaffPrincipal,
  ) {
    const ids = s.role === 'OWNER' ? undefined : s.branches.map((b) => b.id);
    return this.printing.claimKotJob(orderId, ids, body.deviceName);
  }

  @Post('jobs/:jobId/complete')
  @HttpCode(200)
  @Perm('orders.kitchen', 'orders.payment', 'orders.view')
  complete(@Param('jobId') jobId: string, @CurrentStaff() s: StaffPrincipal) {
    const ids = s.role === 'OWNER' ? undefined : s.branches.map((b) => b.id);
    return this.printing.completeJob(jobId, ids);
  }

  @Post('jobs/:jobId/fail')
  @HttpCode(200)
  @Perm('orders.kitchen', 'orders.payment', 'orders.view')
  fail(
    @Param('jobId') jobId: string,
    @Body(new ZodPipe(printJobFailSchema)) body: z.infer<typeof printJobFailSchema>,
    @CurrentStaff() s: StaffPrincipal,
  ) {
    const ids = s.role === 'OWNER' ? undefined : s.branches.map((b) => b.id);
    return this.printing.failJob(jobId, body.error, ids);
  }

  @Post('jobs/:jobId/retry')
  @HttpCode(200)
  @Perm('orders.kitchen', 'orders.payment', 'settings.manage')
  retry(@Param('jobId') jobId: string, @CurrentStaff() s: StaffPrincipal) {
    const ids = s.role === 'OWNER' ? undefined : s.branches.map((b) => b.id);
    return this.printing.retryJob(jobId, ids);
  }
}

@Global()
@Module({
  providers: [PrintingService],
  controllers: [PrintingController],
  exports: [PrintingService],
})
export class PrintingModule {}
