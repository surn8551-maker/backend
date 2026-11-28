import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, Post, Query, UseGuards } from '@nestjs/common';
import type { Employee, LeaveRequest, Prisma } from '@prisma/client';
import {
  compOffGrantSchema,
  dateRange,
  hasPermission,
  holidaySchema,
  leaveDecisionSchema,
  leaveRequestSchema,
  toShopDate,
  weekday,
  type CompOffCreditDto,
  type LeaveRequestDto,
  type LeaveRequestInput,
  type LeaveStatus,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { addDays } from '../../common/util';
import { assertMonthsOpen } from './attendance';
import { PayrollService } from './payroll';

@Injectable()
export class LeaveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly payroll: PayrollService,
  ) {}

  /** Dates in the range that actually consume leave (excludes weekly offs and declared holidays). */
  async workingDates(from: string, to: string, tx: Prisma.TransactionClient | PrismaService = this.prisma): Promise<string[]> {
    const policy = await this.payroll.getPolicy(tx);
    const all = dateRange(from, to);
    const hols = new Set((await tx.holiday.findMany({ where: { date: { gte: from, lte: to } } })).map((h) => h.date));
    return all.filter((d) => !policy.weeklyOffDays.includes(weekday(d)) && !hols.has(d));
  }

  private async toDto(l: LeaveRequest & { employee: Employee }): Promise<LeaveRequestDto> {
    return {
      id: l.id,
      employeeId: l.employeeId,
      employeeName: l.employee.name,
      type: l.type,
      fromDate: l.fromDate,
      toDate: l.toDate,
      days: (await this.workingDates(l.fromDate, l.toDate)).length,
      reason: l.reason,
      status: l.status,
      decisionNote: l.decisionNote,
      createdAt: l.createdAt.toISOString(),
    };
  }

  private async availableCompOff(employeeId: string, onOrAfter: string, tx: Prisma.TransactionClient | PrismaService = this.prisma) {
    return tx.compOffCredit.findMany({
      where: { employeeId, usedOn: null, expiresOn: { gte: onOrAfter } },
      orderBy: { expiresOn: 'asc' },
    });
  }

  async assertEmployeeInScope(employeeId: string, actor: StaffPrincipal) {
    if (actor.role === 'OWNER') return;
    const allowed = branchScopeList(actor)!;
    const emp = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { branches: true } });
    if (!emp) throw notFound('Employee');
    const empBranches = new Set([...(emp.branches?.map((b) => b.branchId) ?? []), ...(emp.branchId ? [emp.branchId] : [])]);
    if (emp.role === 'OWNER' || !allowed.some((id) => empBranches.has(id))) {
      throw appError(403, 'FORBIDDEN', 'You do not have access to this employee');
    }
  }

  async apply(input: LeaveRequestInput, actor: StaffPrincipal): Promise<LeaveRequestDto> {
    const employeeId = input.employeeId ?? actor.id;
    if (employeeId !== actor.id && !hasPermission(actor.role, 'leave.approve')) {
      throw appError(403, 'FORBIDDEN', 'You can only apply leave for yourself');
    }
    if (employeeId !== actor.id) await this.assertEmployeeInScope(employeeId, actor);
    const emp = await this.prisma.employee.findUnique({ where: { id: employeeId } });
    if (!emp || !emp.active) throw notFound('Employee');
    const days = await this.workingDates(input.fromDate, input.toDate);
    if (days.length === 0) throw appError(400, 'NO_WORKING_DAYS', 'The selected dates are all week-offs or holidays');
    const overlap = await this.prisma.leaveRequest.findFirst({
      where: { employeeId, status: { in: ['PENDING', 'APPROVED'] }, fromDate: { lte: input.toDate }, toDate: { gte: input.fromDate } },
    });
    if (overlap) throw appError(409, 'LEAVE_OVERLAP', `Overlaps an existing ${overlap.status.toLowerCase()} leave (${overlap.fromDate} → ${overlap.toDate})`);
    if (input.type === 'COMP_OFF') {
      const credits = await this.availableCompOff(employeeId, input.fromDate);
      if (credits.length < days.length) {
        throw appError(400, 'NO_COMP_OFF', `Only ${credits.length} comp-off day(s) available`, { fieldErrors: { type: [`${credits.length} comp-off day(s) available`] } });
      }
    }
    const l = await this.prisma.leaveRequest.create({
      data: { employeeId, type: input.type, fromDate: input.fromDate, toDate: input.toDate, reason: input.reason },
      include: { employee: true },
    });
    // Leave recorded by the admin is approved in the same step.
    if (input.approveNow && hasPermission(actor.role, 'leave.approve')) {
      return this.decide(l.id, 'APPROVED', 'Recorded by admin', actor);
    }
    return this.toDto(l);
  }

  async list(where: Prisma.LeaveRequestWhereInput): Promise<LeaveRequestDto[]> {
    const rows = await this.prisma.leaveRequest.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200, include: { employee: true } });
    return Promise.all(rows.map((r) => this.toDto(r)));
  }

  async decide(id: string, status: 'APPROVED' | 'REJECTED', note: string | undefined, actor: StaffPrincipal): Promise<LeaveRequestDto> {
    const l = await this.prisma.leaveRequest.findUnique({ where: { id } });
    if (!l) throw notFound('Leave request');
    await this.assertEmployeeInScope(l.employeeId, actor);
    if (l.status !== 'PENDING') throw appError(409, 'ALREADY_DECIDED', `This request is already ${l.status.toLowerCase()}`);
    if (l.employeeId === actor.id && actor.role !== 'OWNER') throw appError(403, 'FORBIDDEN', 'You cannot approve your own leave');

    await this.prisma.$transaction(async (tx) => {
      const r = await tx.leaveRequest.updateMany({
        where: { id, status: 'PENDING' },
        data: { status, decidedById: actor.id, decidedAt: new Date(), decisionNote: note ?? null },
      });
      if (r.count !== 1) throw appError(409, 'ALREADY_DECIDED', 'This request was just decided by someone else');
      if (status === 'APPROVED') {
        const days = await this.workingDates(l.fromDate, l.toDate, tx);
        await assertMonthsOpen(tx, days);
        const existing = await tx.attendance.findMany({ where: { employeeId: l.employeeId, date: { in: days } } });
        const conflict = existing.find((a) => a.checkInAt);
        if (conflict) throw appError(409, 'ATTENDANCE_CONFLICT', `Employee already checked in on ${conflict.date}. Adjust the dates.`);
        if (l.type === 'COMP_OFF') {
          const credits = await this.availableCompOff(l.employeeId, l.fromDate, tx);
          if (credits.length < days.length) throw appError(409, 'NO_COMP_OFF', `Only ${credits.length} comp-off day(s) available`);
          for (const [i, d] of days.entries()) {
            await tx.compOffCredit.update({ where: { id: credits[i]!.id }, data: { usedOn: d, leaveId: l.id } });
          }
        }
        for (const date of days) {
          await tx.attendance.upsert({
            where: { employeeId_date: { employeeId: l.employeeId, date } },
            create: { employeeId: l.employeeId, date, status: l.type, source: 'LEAVE', note: `Leave ${l.id}`, updatedById: actor.id },
            update: { status: l.type, source: 'LEAVE', note: `Leave ${l.id}`, updatedById: actor.id },
          });
        }
      }
      await this.audit.log(actor.id, `leave.${status.toLowerCase()}`, 'LeaveRequest', id, { type: l.type, from: l.fromDate, to: l.toDate }, tx);
    });
    const updated = await this.prisma.leaveRequest.findUniqueOrThrow({ where: { id }, include: { employee: true } });
    return this.toDto(updated);
  }

  /** Employee cancels own pending request; managers can also cancel approved leave (reverts attendance, frees comp-off). */
  async cancel(id: string, actor: StaffPrincipal): Promise<LeaveRequestDto> {
    const l = await this.prisma.leaveRequest.findUnique({ where: { id } });
    if (!l) throw notFound('Leave request');
    const isManager = hasPermission(actor.role, 'leave.approve');
    if (l.employeeId !== actor.id && !isManager) throw notFound('Leave request');
    if (l.employeeId !== actor.id) await this.assertEmployeeInScope(l.employeeId, actor);
    if (l.status === 'APPROVED' && !isManager) throw appError(403, 'FORBIDDEN', 'Ask your manager to cancel approved leave');
    if (l.status !== 'PENDING' && l.status !== 'APPROVED') throw appError(409, 'ALREADY_DECIDED', `This request is ${l.status.toLowerCase()}`);

    await this.prisma.$transaction(async (tx) => {
      if (l.status === 'APPROVED') {
        const days = await this.workingDates(l.fromDate, l.toDate, tx);
        await assertMonthsOpen(tx, days);
        await tx.attendance.deleteMany({ where: { employeeId: l.employeeId, date: { in: days }, source: 'LEAVE', note: `Leave ${l.id}` } });
        await tx.compOffCredit.updateMany({ where: { leaveId: l.id }, data: { usedOn: null, leaveId: null } });
      }
      await tx.leaveRequest.update({ where: { id }, data: { status: 'CANCELLED', decidedById: actor.id, decidedAt: new Date() } });
      await this.audit.log(actor.id, 'leave.cancel', 'LeaveRequest', id, { wasStatus: l.status }, tx);
    });
    const updated = await this.prisma.leaveRequest.findUniqueOrThrow({ where: { id }, include: { employee: true } });
    return this.toDto(updated);
  }

  async compOffs(employeeId?: string, actor?: StaffPrincipal): Promise<CompOffCreditDto[]> {
    if (employeeId && actor) await this.assertEmployeeInScope(employeeId, actor);
    const branchIds = actor && actor.role !== 'OWNER' ? branchScopeList(actor) : undefined;
    const rows = await this.prisma.compOffCredit.findMany({
      where: {
        ...(employeeId ? { employeeId } : {}),
        ...(branchIds
          ? {
              employee: {
                role: { not: 'OWNER' },
                OR: [{ branchId: { in: branchIds } }, { branches: { some: { branchId: { in: branchIds } } } }],
              },
            }
          : {}),
      },
      orderBy: { earnedDate: 'desc' },
      take: 200,
      include: { employee: true },
    });
    return rows.map((c) => ({
      id: c.id,
      employeeId: c.employeeId,
      employeeName: c.employee.name,
      earnedDate: c.earnedDate,
      expiresOn: c.expiresOn,
      usedOn: c.usedOn,
      note: c.note,
    }));
  }

  async grantCompOff(input: z.infer<typeof compOffGrantSchema>, actor: StaffPrincipal) {
    await this.assertEmployeeInScope(input.employeeId, actor);
    const emp = await this.prisma.employee.findUnique({ where: { id: input.employeeId } });
    if (!emp) throw notFound('Employee');
    if (input.earnedDate > toShopDate(new Date())) throw appError(400, 'VALIDATION', 'Comp-off can only be granted for a day already worked', { fieldErrors: { earnedDate: ['Must be today or earlier'] } });
    const policy = await this.payroll.getPolicy();
    const c = await this.prisma.compOffCredit.create({
      data: {
        employeeId: input.employeeId,
        earnedDate: input.earnedDate,
        expiresOn: addDays(input.earnedDate, policy.compOffValidityDays),
        note: input.note,
        grantedBy: actor.id,
      },
    });
    await this.audit.log(actor.id, 'compoff.grant', 'CompOffCredit', c.id, { employeeId: c.employeeId, earnedDate: c.earnedDate });
    return c;
  }

  async revokeCompOff(id: string, actor: StaffPrincipal) {
    const c = await this.prisma.compOffCredit.findUnique({ where: { id } });
    if (!c) throw notFound('Comp-off credit');
    await this.assertEmployeeInScope(c.employeeId, actor);
    if (c.usedOn) throw appError(409, 'COMP_OFF_USED', 'This comp-off has already been used');
    await this.prisma.compOffCredit.delete({ where: { id } });
    await this.audit.log(actor.id, 'compoff.revoke', 'CompOffCredit', id, { employeeId: c.employeeId, earnedDate: c.earnedDate });
  }
}

const statusQuery = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional() });

@Controller()
@UseGuards(StaffGuard)
export class LeaveController {
  constructor(private readonly svc: LeaveService, private readonly prisma: PrismaService) {}

  @Post('leave')
  @Perm('self.service')
  apply(@Body(new ZodPipe(leaveRequestSchema)) b: LeaveRequestInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.apply(b, s);
  }

  @Get('leave/me')
  @Perm('self.service')
  mine(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.list({ employeeId: s.id });
  }

  @Get('leave/me/comp-offs')
  @Perm('self.service')
  myCompOffs(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.compOffs(s.id);
  }

  @Post('leave/:id/cancel')
  @Perm('self.service')
  @HttpCode(200)
  cancel(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.cancel(id, s);
  }

  @Get('admin/leave')
  @Perm('leave.approve')
  list(@Query(new ZodPipe(statusQuery)) q: { status?: LeaveStatus }, @CurrentStaff() s: StaffPrincipal) {
    const branchIds = s.role === 'OWNER' ? undefined : branchScopeList(s);
    return this.svc.list({
      ...(q.status ? { status: q.status } : {}),
      ...(branchIds
        ? {
            employee: {
              role: { not: 'OWNER' },
              OR: [{ branchId: { in: branchIds } }, { branches: { some: { branchId: { in: branchIds } } } }],
            },
          }
        : {}),
    });
  }

  @Post('admin/leave/:id/decision')
  @HttpCode(200)
  @Perm('leave.approve')
  decide(@Param('id') id: string, @Body(new ZodPipe(leaveDecisionSchema)) b: z.infer<typeof leaveDecisionSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.decide(id, b.status, b.note, s);
  }

  @Get('admin/comp-offs')
  @Perm('leave.approve')
  compOffs(@Query('employeeId') employeeId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.compOffs(employeeId || undefined, s);
  }

  @Post('admin/comp-offs')
  @Perm('leave.approve')
  grant(@Body(new ZodPipe(compOffGrantSchema)) b: z.infer<typeof compOffGrantSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.grantCompOff(b, s);
  }

  @Delete('admin/comp-offs/:id')
  @HttpCode(204)
  @Perm('leave.approve')
  revoke(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.revokeCompOff(id, s);
  }

  // ----- Holidays (readable by all staff, editable by managers) -----
  @Get('holidays')
  @Perm('self.service', 'attendance.manage', 'leave.approve')
  holidays(@Query('year') year?: string) {
    const y = /^\d{4}$/.test(year ?? '') ? year! : toShopDate(new Date()).slice(0, 4);
    return this.prisma.holiday.findMany({ where: { date: { gte: `${y}-01-01`, lte: `${y}-12-31` } }, orderBy: { date: 'asc' } });
  }

  @Post('admin/holidays')
  @Perm('attendance.manage')
  async addHoliday(@Body(new ZodPipe(holidaySchema)) b: z.infer<typeof holidaySchema>) {
    await assertMonthsOpen(this.prisma, [b.date]);
    return this.prisma.holiday.create({ data: b });
  }

  @Delete('admin/holidays/:id')
  @HttpCode(204)
  @Perm('attendance.manage')
  async deleteHoliday(@Param('id') id: string) {
    const h = await this.prisma.holiday.findUnique({ where: { id } });
    if (!h) throw notFound('Holiday');
    await assertMonthsOpen(this.prisma, [h.date]);
    await this.prisma.holiday.delete({ where: { id } });
  }
}
