import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import type { Attendance, Prisma } from '@prisma/client';
import {
  attendanceQuerySchema,
  attendanceUpsertSchema,
  dateRange,
  MAX_SHIFT_MINUTES,
  toShopDate,
  type AttendanceDto,
  type AttendanceUpsertInput,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { iso } from '../../common/util';

export const toAttendanceDto = (a: Attendance): AttendanceDto => ({
  id: a.id,
  employeeId: a.employeeId,
  date: a.date,
  status: a.status,
  checkInAt: iso(a.checkInAt),
  checkOutAt: iso(a.checkOutAt),
  note: a.note,
  source: a.source,
});

type Tx = Prisma.TransactionClient | PrismaService;

/** Attendance in a locked payroll month is frozen. */
export async function assertMonthsOpen(tx: Tx, dates: string[]) {
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))];
  const locked = await tx.payrollRun.findFirst({ where: { month: { in: months }, status: 'LOCKED' } });
  if (locked) throw appError(409, 'PAYROLL_LOCKED', `Payroll for ${locked.month} is locked; attendance cannot be changed`);
}

@Injectable()
export class AttendanceService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async today(employeeId: string) {
    const date = toShopDate(new Date());
    const a = await this.prisma.attendance.findUnique({ where: { employeeId_date: { employeeId, date } } });
    return { date, record: a ? toAttendanceDto(a) : null };
  }

  async checkIn(employeeId: string) {
    const now = new Date();
    const date = toShopDate(now);
    await assertMonthsOpen(this.prisma, [date]);
    const existing = await this.prisma.attendance.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (existing?.checkInAt) throw appError(409, 'ALREADY_CHECKED_IN', 'You have already checked in today');
    if (existing && existing.source !== 'SELF' && existing.status !== 'PRESENT' && existing.status !== 'HALF_DAY') {
      throw appError(409, 'ON_LEAVE', `Today is marked as ${existing.status.toLowerCase().replace('_', ' ')}. Ask your manager to update it.`);
    }
    const a = await this.prisma.attendance.upsert({
      where: { employeeId_date: { employeeId, date } },
      create: { employeeId, date, status: 'PRESENT', checkInAt: now, source: 'SELF' },
      update: { checkInAt: now },
    });
    return toAttendanceDto(a);
  }

  async checkOut(employeeId: string) {
    const date = toShopDate(new Date());
    const a = await this.prisma.attendance.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (!a?.checkInAt) throw appError(409, 'NOT_CHECKED_IN', 'Please check in first');
    if (a.checkOutAt) throw appError(409, 'ALREADY_CHECKED_OUT', 'You have already checked out today');
    return toAttendanceDto(await this.prisma.attendance.update({ where: { id: a.id }, data: { checkOutAt: new Date() } }));
  }

  private async assertEmployeeInBranchScope(employeeId: string, actor?: StaffPrincipal) {
    if (!actor || actor.role === 'OWNER') return;
    const allowed = branchScopeList(actor)!;
    const emp = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { branches: true } });
    if (!emp) throw notFound('Employee');
    const empBranches = new Set([...(emp.branches?.map((b) => b.branchId) ?? []), ...(emp.branchId ? [emp.branchId] : [])]);
    if (emp.role === 'OWNER' || !allowed.some((id) => empBranches.has(id))) {
      throw appError(403, 'FORBIDDEN', 'You do not have access to this employee');
    }
  }

  async list(q: z.infer<typeof attendanceQuerySchema>, actor?: StaffPrincipal) {
    if (q.from > q.to || dateRange(q.from, q.to).length > 62) throw appError(400, 'RANGE', 'Choose a range of up to 62 days');
    if (q.employeeId) await this.assertEmployeeInBranchScope(q.employeeId, actor);
    const branchIds = actor && actor.role !== 'OWNER' ? branchScopeList(actor) : undefined;
    const rows = await this.prisma.attendance.findMany({
      where: {
        date: { gte: q.from, lte: q.to },
        ...(q.employeeId ? { employeeId: q.employeeId } : {}),
        ...(branchIds
          ? {
              employee: {
                role: { not: 'OWNER' },
                OR: [{ branchId: { in: branchIds } }, { branches: { some: { branchId: { in: branchIds } } } }],
              },
            }
          : {}),
      },
      orderBy: [{ date: 'asc' }],
    });
    return rows.map(toAttendanceDto);
  }

  async upsert(input: AttendanceUpsertInput, actor: StaffPrincipal) {
    const emp = await this.prisma.employee.findUnique({ where: { id: input.employeeId } });
    if (!emp) throw notFound('Employee');
    await this.assertEmployeeInBranchScope(input.employeeId, actor);
    await assertMonthsOpen(this.prisma, [input.date]);
    if (input.checkInAt && input.checkOutAt) {
      const mins = (new Date(input.checkOutAt).getTime() - new Date(input.checkInAt).getTime()) / 60000;
      if (mins <= 0) throw appError(400, 'TIME_ORDER', 'Check-out must be after check-in', { fieldErrors: { checkOutAt: ['Must be after check-in'] } });
      if (mins > MAX_SHIFT_MINUTES) throw appError(400, 'SHIFT_TOO_LONG', 'A shift cannot be longer than 20 hours — check AM/PM', { fieldErrors: { checkOutAt: ['Too long'] } });
    }
    if (input.checkOutAt && !input.checkInAt) throw appError(400, 'NOT_CHECKED_IN', 'Enter the check-in time first', { fieldErrors: { checkInAt: ['Required'] } });
    const data = {
      status: input.status,
      checkInAt: input.checkInAt ? new Date(input.checkInAt) : null,
      checkOutAt: input.checkOutAt ? new Date(input.checkOutAt) : null,
      note: input.note ?? null,
      source: 'ADMIN' as const,
      updatedById: actor.id,
    };
    const before = await this.prisma.attendance.findUnique({ where: { employeeId_date: { employeeId: input.employeeId, date: input.date } } });
    const a = await this.prisma.attendance.upsert({
      where: { employeeId_date: { employeeId: input.employeeId, date: input.date } },
      create: { employeeId: input.employeeId, date: input.date, ...data },
      update: data,
    });
    await this.audit.log(actor.id, 'attendance.set', 'Attendance', a.id, { employeeId: a.employeeId, date: a.date, from: before?.status ?? null, to: a.status, checkInAt: iso(a.checkInAt), checkOutAt: iso(a.checkOutAt) });
    return toAttendanceDto(a);
  }

  async remove(id: string, actor: StaffPrincipal) {
    const a = await this.prisma.attendance.findUnique({ where: { id } });
    if (!a) throw notFound('Attendance');
    await this.assertEmployeeInBranchScope(a.employeeId, actor);
    await assertMonthsOpen(this.prisma, [a.date]);
    await this.prisma.attendance.delete({ where: { id } });
    await this.audit.log(actor.id, 'attendance.clear', 'Attendance', id, { employeeId: a.employeeId, date: a.date, was: a.status });
  }
}

@Controller('attendance')
@UseGuards(StaffGuard)
export class AttendanceController {
  constructor(private readonly svc: AttendanceService) {}

  // ----- Self-service -----
  @Get('me/today')
  @Perm('self.service')
  today(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.today(s.id);
  }

  @Post('me/check-in')
  @Perm('self.service')
  @HttpCode(200)
  checkIn(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.checkIn(s.id);
  }

  @Post('me/check-out')
  @Perm('self.service')
  @HttpCode(200)
  checkOut(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.checkOut(s.id);
  }

  @Get('me')
  @Perm('self.service')
  mine(@Query(new ZodPipe(attendanceQuerySchema.omit({ employeeId: true }))) q: { from: string; to: string }, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.list({ ...q, employeeId: s.id });
  }

  // ----- Admin -----
  @Get()
  @Perm('attendance.manage')
  list(@Query(new ZodPipe(attendanceQuerySchema)) q: z.infer<typeof attendanceQuerySchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.list(q, s);
  }

  @Put()
  @Perm('attendance.manage')
  upsert(@Body(new ZodPipe(attendanceUpsertSchema)) b: AttendanceUpsertInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.upsert(b, s);
  }

  @Delete(':id')
  @HttpCode(204)
  @Perm('attendance.manage')
  remove(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.remove(id, s);
  }
}
