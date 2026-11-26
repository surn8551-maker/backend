import { Body, Controller, Delete, Get, Header, HttpCode, Injectable, Param, Post, Put, UseGuards } from '@nestjs/common';
import type { Prisma, PayrollPolicy as PolicyRow } from '@prisma/client';
import {
  computePayslip,
  datesInMonth,
  payrollPolicySchema,
  payrollRunSchema,
  payslipAdjustmentSchema,
  toCsv,
  type AttendanceStatus,
  type PayrollPolicy,
  type PayrollRunDto,
  type PayslipDto,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { iso } from '../../common/util';

type Tx = Prisma.TransactionClient | PrismaService;

const toPolicy = (p: PolicyRow): PayrollPolicy => ({
  salaryBasis: p.salaryBasis,
  fixedDaysPerMonth: p.fixedDaysPerMonth,
  halfDayPercent: p.halfDayPercent,
  paidCasualLeavePerMonth: p.paidCasualLeavePerMonth,
  paidSickLeavePerMonth: p.paidSickLeavePerMonth,
  weeklyOffDays: p.weeklyOffDays,
  paidHolidays: p.paidHolidays,
  unmarkedWorkingDay: p.unmarkedWorkingDay === 'PRESENT' ? 'PRESENT' : 'ABSENT',
  compOffValidityDays: p.compOffValidityDays,
});

const payslipInclude = { employee: true, adjustments: { orderBy: { createdAt: 'asc' as const } } } satisfies Prisma.PayslipInclude;
type PayslipRow = Prisma.PayslipGetPayload<{ include: typeof payslipInclude }>;

const toPayslipDto = (p: PayslipRow): PayslipDto => ({
  id: p.id,
  employeeId: p.employeeId,
  employeeName: p.employee.name,
  payableDays: p.payableUnits / 100,
  grossPaise: p.grossPaise,
  adjustmentsPaise: p.adjustmentsPaise,
  netPaise: p.netPaise,
  breakdown: p.breakdown as PayslipDto['breakdown'],
  adjustments: p.adjustments.map((a) => ({ id: a.id, label: a.label, amountPaise: a.amountPaise })),
});

@Injectable()
export class PayrollService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async getPolicy(tx: Tx = this.prisma): Promise<PayrollPolicy> {
    const row = (await tx.payrollPolicy.findUnique({ where: { id: 1 } })) ?? (await this.prisma.payrollPolicy.create({ data: { id: 1 } }));
    return toPolicy(row);
  }

  async updatePolicy(input: z.infer<typeof payrollPolicySchema>, actorId: string): Promise<PayrollPolicy> {
    const before = await this.getPolicy();
    const row = await this.prisma.payrollPolicy.upsert({
      where: { id: 1 },
      create: { id: 1, ...input, weeklyOffDays: [...new Set(input.weeklyOffDays)].sort(), updatedById: actorId },
      update: { ...input, weeklyOffDays: [...new Set(input.weeklyOffDays)].sort(), updatedById: actorId },
    });
    await this.audit.log(actorId, 'payroll.policy', 'PayrollPolicy', '1', { before, after: toPolicy(row) } as unknown as Prisma.InputJsonValue);
    return toPolicy(row);
  }

  private async runDto(id: string, withSlips: boolean): Promise<PayrollRunDto> {
    const run = await this.prisma.payrollRun.findUnique({
      where: { id },
      include: { payslips: { include: payslipInclude, orderBy: { employee: { name: 'asc' } } } },
    });
    if (!run) throw notFound('Payroll run');
    return {
      id: run.id,
      month: run.month,
      status: run.status,
      createdAt: run.createdAt.toISOString(),
      lockedAt: iso(run.lockedAt),
      totalNetPaise: run.payslips.reduce((s, p) => s + p.netPaise, 0),
      ...(withSlips ? { payslips: run.payslips.map(toPayslipDto) } : {}),
    };
  }

  async listRuns(): Promise<PayrollRunDto[]> {
    const runs = await this.prisma.payrollRun.findMany({ orderBy: { month: 'desc' }, take: 36, include: { payslips: { select: { netPaise: true } } } });
    return runs.map((r) => ({
      id: r.id,
      month: r.month,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      lockedAt: iso(r.lockedAt),
      totalNetPaise: r.payslips.reduce((s, p) => s + p.netPaise, 0),
    }));
  }

  getRun(id: string) {
    return this.runDto(id, true);
  }

  /** Create or recalculate a DRAFT run from current attendance and policy. Manual adjustments are preserved. */
  async calculate(month: string, actorId: string): Promise<PayrollRunDto> {
    const dates = datesInMonth(month);
    const first = dates[0]!;
    const last = dates[dates.length - 1]!;
    const policy = await this.getPolicy();
    const existing = await this.prisma.payrollRun.findUnique({ where: { month } });
    if (existing?.status === 'LOCKED') throw appError(409, 'PAYROLL_LOCKED', `Payroll for ${month} is locked`);

    const [employees, attendance, holidays] = await Promise.all([
      this.prisma.employee.findMany({ where: { joinDate: { lte: last }, OR: [{ exitDate: null }, { exitDate: { gte: first } }] } }),
      this.prisma.attendance.findMany({ where: { date: { gte: first, lte: last } } }),
      this.prisma.holiday.findMany({ where: { date: { gte: first, lte: last } } }),
    ]);
    const holidaySet = new Set(holidays.map((h) => h.date));
    const attByEmp = new Map<string, Record<string, AttendanceStatus>>();
    for (const a of attendance) {
      const m = attByEmp.get(a.employeeId) ?? {};
      m[a.date] = a.status;
      attByEmp.set(a.employeeId, m);
    }

    const run = await this.prisma.$transaction(async (tx) => {
      const r = existing
        ? await tx.payrollRun.update({ where: { id: existing.id }, data: { policy: policy as unknown as Prisma.InputJsonValue } })
        : await tx.payrollRun.create({ data: { month, policy: policy as unknown as Prisma.InputJsonValue } });
      // Inactive employees with no attendance in the month and no exit date are skipped.
      const eligible = employees.filter((e) => e.active || e.exitDate || attByEmp.has(e.id));
      await tx.payslip.deleteMany({ where: { runId: r.id, employeeId: { notIn: eligible.map((e) => e.id) } } });
      for (const e of eligible) {
        const calc = computePayslip({
          month,
          employee: { salaryType: e.salaryType, monthlySalaryPaise: e.monthlySalaryPaise, dailyRatePaise: e.dailyRatePaise, joinDate: e.joinDate, exitDate: e.exitDate },
          attendance: attByEmp.get(e.id) ?? {},
          holidays: holidaySet,
          policy,
        });
        const breakdown = {
          daysInMonth: calc.daysInMonth,
          employedDays: calc.employedDays,
          divisorDays: calc.divisorDays,
          counts: calc.counts,
          salaryType: e.salaryType,
          monthlySalaryPaise: e.monthlySalaryPaise,
          dailyRatePaise: e.dailyRatePaise,
        };
        const slip = await tx.payslip.upsert({
          where: { runId_employeeId: { runId: r.id, employeeId: e.id } },
          create: { runId: r.id, employeeId: e.id, payableUnits: calc.payableUnits, grossPaise: calc.grossPaise, netPaise: calc.grossPaise, breakdown },
          update: { payableUnits: calc.payableUnits, grossPaise: calc.grossPaise, breakdown },
          include: { adjustments: true },
        });
        const adj = slip.adjustments.reduce((s, a) => s + a.amountPaise, 0);
        await tx.payslip.update({ where: { id: slip.id }, data: { adjustmentsPaise: adj, netPaise: calc.grossPaise + adj } });
      }
      await this.audit.log(actorId, 'payroll.calculate', 'PayrollRun', r.id, { month, employees: eligible.length }, tx);
      return r;
    });
    return this.runDto(run.id, true);
  }

  private async draftSlip(payslipId: string) {
    const slip = await this.prisma.payslip.findUnique({ where: { id: payslipId }, include: { run: true } });
    if (!slip) throw notFound('Payslip');
    if (slip.run.status === 'LOCKED') throw appError(409, 'PAYROLL_LOCKED', `Payroll for ${slip.run.month} is locked`);
    return slip;
  }

  private async recomputeNet(tx: Prisma.TransactionClient, payslipId: string) {
    const slip = await tx.payslip.findUniqueOrThrow({ where: { id: payslipId }, include: { adjustments: true } });
    const adj = slip.adjustments.reduce((s, a) => s + a.amountPaise, 0);
    await tx.payslip.update({ where: { id: payslipId }, data: { adjustmentsPaise: adj, netPaise: slip.grossPaise + adj } });
  }

  async addAdjustment(payslipId: string, input: z.infer<typeof payslipAdjustmentSchema>, actorId: string) {
    const slip = await this.draftSlip(payslipId);
    await this.prisma.$transaction(async (tx) => {
      await tx.payslipAdjustment.create({ data: { payslipId, label: input.label, amountPaise: input.amountPaise, createdBy: actorId } });
      await this.recomputeNet(tx, payslipId);
      await this.audit.log(actorId, 'payroll.adjust', 'Payslip', payslipId, input, tx);
    });
    return this.runDto(slip.runId, true);
  }

  async removeAdjustment(adjustmentId: string, actorId: string) {
    const adj = await this.prisma.payslipAdjustment.findUnique({ where: { id: adjustmentId } });
    if (!adj) throw notFound('Adjustment');
    const slip = await this.draftSlip(adj.payslipId);
    await this.prisma.$transaction(async (tx) => {
      await tx.payslipAdjustment.delete({ where: { id: adjustmentId } });
      await this.recomputeNet(tx, adj.payslipId);
      await this.audit.log(actorId, 'payroll.adjust.remove', 'Payslip', adj.payslipId, { label: adj.label, amountPaise: adj.amountPaise }, tx);
    });
    return this.runDto(slip.runId, true);
  }

  async setLock(id: string, lock: boolean, actorId: string, reason?: string) {
    const run = await this.prisma.payrollRun.findUnique({ where: { id } });
    if (!run) throw notFound('Payroll run');
    if (!lock && !reason) throw appError(400, 'VALIDATION', 'A reason is required to unlock', { fieldErrors: { reason: ['Required'] } });
    const r = await this.prisma.payrollRun.updateMany({
      where: { id, status: lock ? 'DRAFT' : 'LOCKED' },
      data: lock ? { status: 'LOCKED', lockedAt: new Date(), lockedBy: actorId } : { status: 'DRAFT', lockedAt: null, lockedBy: null },
    });
    if (r.count !== 1) throw appError(409, 'CONFLICT', `Payroll is already ${lock ? 'locked' : 'unlocked'}`);
    await this.audit.log(actorId, lock ? 'payroll.lock' : 'payroll.unlock', 'PayrollRun', id, { month: run.month, reason: reason ?? null });
    return this.runDto(id, true);
  }

  async csv(id: string): Promise<string> {
    const run = await this.runDto(id, true);
    return toCsv(
      ['Month', 'Employee', 'Salary type', 'Monthly salary', 'Daily rate', 'Payable days', 'Present', 'Half days', 'Paid leave', 'Unpaid/absent', 'Gross', 'Adjustments', 'Net'],
      (run.payslips ?? []).map((p) => {
        const c = p.breakdown.counts;
        return [
          run.month,
          p.employeeName,
          p.breakdown.salaryType,
          (p.breakdown.monthlySalaryPaise / 100).toFixed(2),
          (p.breakdown.dailyRatePaise / 100).toFixed(2),
          p.payableDays,
          c.PRESENT ?? 0,
          c.HALF_DAY ?? 0,
          (c.CASUAL_LEAVE ?? 0) + (c.SICK_LEAVE ?? 0) + (c.COMP_OFF ?? 0) - (c.UNPAID_EXCESS_LEAVE ?? 0),
          (c.ABSENT ?? 0) + (c.UNPAID_LEAVE ?? 0) + (c.UNPAID_EXCESS_LEAVE ?? 0),
          (p.grossPaise / 100).toFixed(2),
          (p.adjustmentsPaise / 100).toFixed(2),
          (p.netPaise / 100).toFixed(2),
        ];
      }),
    );
  }
}

const unlockSchema = z.object({ reason: z.string().trim().min(3).max(300) });

@Controller('admin/payroll')
@UseGuards(StaffGuard)
@Perm('payroll.manage')
export class PayrollController {
  constructor(private readonly svc: PayrollService) {}

  @Get('policy')
  policy() {
    return this.svc.getPolicy();
  }

  @Put('policy')
  updatePolicy(@Body(new ZodPipe(payrollPolicySchema)) b: z.infer<typeof payrollPolicySchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.updatePolicy(b, s.id);
  }

  @Get('runs')
  runs() {
    return this.svc.listRuns();
  }

  @Post('runs')
  @HttpCode(200)
  calculate(@Body(new ZodPipe(payrollRunSchema)) b: { month: string }, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.calculate(b.month, s.id);
  }

  @Get('runs/:id')
  run(@Param('id') id: string) {
    return this.svc.getRun(id);
  }

  @Get('runs/:id/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  csv(@Param('id') id: string) {
    return this.svc.csv(id);
  }

  @Post('runs/:id/lock')
  @HttpCode(200)
  lock(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.setLock(id, true, s.id);
  }

  @Post('runs/:id/unlock')
  @HttpCode(200)
  unlock(@Param('id') id: string, @Body(new ZodPipe(unlockSchema)) b: { reason: string }, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.setLock(id, false, s.id, b.reason);
  }

  @Post('payslips/:id/adjustments')
  @HttpCode(200)
  addAdjustment(@Param('id') id: string, @Body(new ZodPipe(payslipAdjustmentSchema)) b: z.infer<typeof payslipAdjustmentSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.addAdjustment(id, b, s.id);
  }

  @Delete('adjustments/:id')
  removeAdjustment(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.removeAdjustment(id, s.id);
  }
}
