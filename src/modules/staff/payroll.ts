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
import { branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { iso } from '../../common/util';
import { employeeBranchIds } from './employees';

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

const payslipInclude = {
  employee: { include: { branches: { select: { branchId: true } } } },
  adjustments: { orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.PayslipInclude;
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

  async updatePolicy(input: z.infer<typeof payrollPolicySchema>, actor: StaffPrincipal): Promise<PayrollPolicy> {
    if (actor.role !== 'OWNER') throw appError(403, 'FORBIDDEN', 'Only the owner can update payroll policy');
    const before = await this.getPolicy();
    const row = await this.prisma.payrollPolicy.upsert({
      where: { id: 1 },
      create: { id: 1, ...input, weeklyOffDays: [...new Set(input.weeklyOffDays)].sort(), updatedById: actor.id },
      update: { ...input, weeklyOffDays: [...new Set(input.weeklyOffDays)].sort(), updatedById: actor.id },
    });
    await this.audit.log(actor.id, 'payroll.policy', 'PayrollPolicy', '1', { before, after: toPolicy(row) } as unknown as Prisma.InputJsonValue);
    return toPolicy(row);
  }

  private async runDto(id: string, withSlips: boolean, actor?: StaffPrincipal): Promise<PayrollRunDto> {
    const run = await this.prisma.payrollRun.findUnique({
      where: { id },
      include: { payslips: { include: payslipInclude, orderBy: { employee: { name: 'asc' } } } },
    });
    if (!run) throw notFound('Payroll run');
    const allowed = actor && actor.role !== 'OWNER' ? new Set(branchScopeList(actor) ?? []) : null;
    const slips = allowed ? run.payslips.filter((p) => employeeBranchIds(p.employee).some((bid) => allowed.has(bid))) : run.payslips;
    return {
      id: run.id,
      month: run.month,
      status: run.status,
      createdAt: run.createdAt.toISOString(),
      lockedAt: iso(run.lockedAt),
      totalNetPaise: slips.reduce((s, p) => s + p.netPaise, 0),
      ...(withSlips ? { payslips: slips.map(toPayslipDto) } : {}),
    };
  }

  async listRuns(actor: StaffPrincipal): Promise<PayrollRunDto[]> {
    const allowed = actor.role !== 'OWNER' ? new Set(branchScopeList(actor) ?? []) : null;
    const runs = await this.prisma.payrollRun.findMany({
      orderBy: { month: 'desc' },
      take: 36,
      include: {
        payslips: {
          select: {
            netPaise: true,
            employee: { select: { branchId: true, branches: { select: { branchId: true } } } },
          },
        },
      },
    });
    return runs.map((r) => {
      const slips = allowed
        ? r.payslips.filter(
            (p) => (p.employee.branchId !== null && allowed.has(p.employee.branchId)) || p.employee.branches.some((b) => allowed.has(b.branchId)),
          )
        : r.payslips;
      return {
        id: r.id,
        month: r.month,
        status: r.status,
        createdAt: r.createdAt.toISOString(),
        lockedAt: iso(r.lockedAt),
        totalNetPaise: slips.reduce((s, p) => s + p.netPaise, 0),
      };
    });
  }

  getRun(id: string, actor: StaffPrincipal) {
    return this.runDto(id, true, actor);
  }

  /** Create or recalculate a DRAFT run from current attendance and policy. Manual adjustments are preserved. */
  async calculate(month: string, actor: StaffPrincipal): Promise<PayrollRunDto> {
    const dates = datesInMonth(month);
    const first = dates[0]!;
    const last = dates[dates.length - 1]!;
    const policy = await this.getPolicy();
    const existing = await this.prisma.payrollRun.findUnique({ where: { month } });
    if (existing?.status === 'LOCKED') throw appError(409, 'PAYROLL_LOCKED', `Payroll for ${month} is locked`);

    const allowed = branchScopeList(actor);
    const empWhere: Prisma.EmployeeWhereInput = {
      joinDate: { lte: last },
      OR: [{ exitDate: null }, { exitDate: { gte: first } }],
      ...(allowed ? { AND: [{ OR: [{ branchId: { in: allowed } }, { branches: { some: { branchId: { in: allowed } } } }] }] } : {}),
    };
    const [employees, attendance, holidays] = await Promise.all([
      this.prisma.employee.findMany({ where: empWhere }),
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
      const ineligibleIds = employees.filter((e) => !eligible.some((el) => el.id === e.id)).map((e) => e.id);
      if (allowed) {
        if (ineligibleIds.length > 0) await tx.payslip.deleteMany({ where: { runId: r.id, employeeId: { in: ineligibleIds } } });
      } else {
        await tx.payslip.deleteMany({ where: { runId: r.id, employeeId: { notIn: eligible.map((e) => e.id) } } });
      }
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
      await this.audit.log(actor.id, 'payroll.calculate', 'PayrollRun', r.id, { month, employees: eligible.length }, tx);
      return r;
    });
    return this.runDto(run.id, true, actor);
  }

  private async draftSlip(payslipId: string, actor: StaffPrincipal) {
    const slip = await this.prisma.payslip.findUnique({
      where: { id: payslipId },
      include: { run: true, employee: { include: { branches: { select: { branchId: true } } } } },
    });
    if (!slip) throw notFound('Payslip');
    if (actor.role !== 'OWNER') {
      const allowed = new Set(branchScopeList(actor) ?? []);
      if (!employeeBranchIds(slip.employee).some((bid) => allowed.has(bid))) {
        throw appError(403, 'FORBIDDEN', 'You do not have access to this employee');
      }
    }
    if (slip.run.status === 'LOCKED') throw appError(409, 'PAYROLL_LOCKED', `Payroll for ${slip.run.month} is locked`);
    return slip;
  }

  private async recomputeNet(tx: Prisma.TransactionClient, payslipId: string) {
    const slip = await tx.payslip.findUniqueOrThrow({ where: { id: payslipId }, include: { adjustments: true } });
    const adj = slip.adjustments.reduce((s, a) => s + a.amountPaise, 0);
    await tx.payslip.update({ where: { id: payslipId }, data: { adjustmentsPaise: adj, netPaise: slip.grossPaise + adj } });
  }

  async addAdjustment(payslipId: string, input: z.infer<typeof payslipAdjustmentSchema>, actor: StaffPrincipal) {
    const slip = await this.draftSlip(payslipId, actor);
    await this.prisma.$transaction(async (tx) => {
      await tx.payslipAdjustment.create({ data: { payslipId, label: input.label, amountPaise: input.amountPaise, createdBy: actor.id } });
      await this.recomputeNet(tx, payslipId);
      await this.audit.log(actor.id, 'payroll.adjust', 'Payslip', payslipId, input, tx);
    });
    return this.runDto(slip.runId, true, actor);
  }

  async removeAdjustment(adjustmentId: string, actor: StaffPrincipal) {
    const adj = await this.prisma.payslipAdjustment.findUnique({ where: { id: adjustmentId } });
    if (!adj) throw notFound('Adjustment');
    const slip = await this.draftSlip(adj.payslipId, actor);
    await this.prisma.$transaction(async (tx) => {
      await tx.payslipAdjustment.delete({ where: { id: adjustmentId } });
      await this.recomputeNet(tx, adj.payslipId);
      await this.audit.log(actor.id, 'payroll.adjust.remove', 'Payslip', adj.payslipId, { label: adj.label, amountPaise: adj.amountPaise }, tx);
    });
    return this.runDto(slip.runId, true, actor);
  }

  async setLock(id: string, lock: boolean, actor: StaffPrincipal, reason?: string) {
    if (actor.role !== 'OWNER') throw appError(403, 'FORBIDDEN', 'Only the owner can lock or unlock payroll');
    const run = await this.prisma.payrollRun.findUnique({ where: { id } });
    if (!run) throw notFound('Payroll run');
    if (!lock && !reason) throw appError(400, 'VALIDATION', 'A reason is required to unlock', { fieldErrors: { reason: ['Required'] } });
    const r = await this.prisma.payrollRun.updateMany({
      where: { id, status: lock ? 'DRAFT' : 'LOCKED' },
      data: lock ? { status: 'LOCKED', lockedAt: new Date(), lockedBy: actor.id } : { status: 'DRAFT', lockedAt: null, lockedBy: null },
    });
    if (r.count !== 1) throw appError(409, 'CONFLICT', `Payroll is already ${lock ? 'locked' : 'unlocked'}`);
    await this.audit.log(actor.id, lock ? 'payroll.lock' : 'payroll.unlock', 'PayrollRun', id, { month: run.month, reason: reason ?? null });
    return this.runDto(id, true, actor);
  }

  async csv(id: string, actor: StaffPrincipal): Promise<string> {
    const run = await this.runDto(id, true, actor);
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
    return this.svc.updatePolicy(b, s);
  }

  @Get('runs')
  runs(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.listRuns(s);
  }

  @Post('runs')
  @HttpCode(200)
  calculate(@Body(new ZodPipe(payrollRunSchema)) b: { month: string }, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.calculate(b.month, s);
  }

  @Get('runs/:id')
  run(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.getRun(id, s);
  }

  @Get('runs/:id/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  csv(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.csv(id, s);
  }

  @Post('runs/:id/lock')
  @HttpCode(200)
  lock(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.setLock(id, true, s);
  }

  @Post('runs/:id/unlock')
  @HttpCode(200)
  unlock(@Param('id') id: string, @Body(new ZodPipe(unlockSchema)) b: { reason: string }, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.setLock(id, false, s, b.reason);
  }

  @Post('payslips/:id/adjustments')
  @HttpCode(200)
  addAdjustment(@Param('id') id: string, @Body(new ZodPipe(payslipAdjustmentSchema)) b: z.infer<typeof payslipAdjustmentSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.addAdjustment(id, b, s);
  }

  @Delete('adjustments/:id')
  removeAdjustment(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.removeAdjustment(id, s);
  }
}
