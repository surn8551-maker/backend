import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import type { Attendance, Prisma } from '@prisma/client';
import {
  attendanceActionSchema,
  attendanceQuerySchema,
  attendanceUpsertSchema,
  dateRange,
  MAX_SHIFT_MINUTES,
  toShopDate,
  type AttendanceActionInput,
  type AttendanceDto,
  type AttendanceUpsertInput,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { addDays, iso } from '../../common/util';

const LEAVE_STATUSES = new Set(['CASUAL_LEAVE', 'SICK_LEAVE', 'COMP_OFF', 'UNPAID_LEAVE']);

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

  private async performCheckIn(employeeId: string, opts: { date?: string; source: 'SELF' | 'ADMIN'; actor?: StaffPrincipal }): Promise<AttendanceDto> {
    const now = new Date();
    const today = toShopDate(now);
    const date = opts.date ?? today;
    if (date !== today) {
      throw appError(400, 'NOT_TODAY', 'Check-in uses live server time and is only allowed for today');
    }
    if (opts.actor) await this.assertEmployeeInBranchScope(employeeId, opts.actor);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employeeId} FOR UPDATE`;
      const emp = await tx.employee.findUnique({ where: { id: employeeId } });
      if (!emp || !emp.active) throw notFound('Employee');
      await assertMonthsOpen(tx, [date]);

      const prevDate = addDays(date, -1);
      const prev = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId, date: prevDate } } });
      if (prev?.checkInAt && !prev.checkOutAt) {
        const prevMins = (now.getTime() - prev.checkInAt.getTime()) / 60000;
        if (prevMins > 0 && prevMins <= MAX_SHIFT_MINUTES) {
          throw appError(409, 'ACTIVE_OVERNIGHT_SHIFT', 'Employee is still checked in from yesterday. Check out first.');
        }
      }

      const existing = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId, date } } });
      if (existing?.checkInAt) {
        throw appError(409, 'ALREADY_CHECKED_IN', opts.actor ? 'Employee is already checked in today' : 'You have already checked in today');
      }
      if (existing && (existing.source === 'LEAVE' || LEAVE_STATUSES.has(existing.status) || (!opts.actor && existing.source !== 'SELF' && existing.status !== 'PRESENT' && existing.status !== 'HALF_DAY'))) {
        throw appError(409, 'ON_LEAVE', `Today is marked as ${existing.status.toLowerCase().replace(/_/g, ' ')}. Clear or cancel leave before checking in.`);
      }

      const nextStatus = existing?.status === 'HALF_DAY' ? 'HALF_DAY' : 'PRESENT';
      const a = await tx.attendance.upsert({
        where: { employeeId_date: { employeeId, date } },
        create: {
          employeeId,
          date,
          status: 'PRESENT',
          checkInAt: now,
          source: opts.source,
          ...(opts.actor ? { updatedById: opts.actor.id } : {}),
        },
        update: {
          status: nextStatus,
          checkInAt: now,
          source: opts.source,
          ...(opts.actor ? { updatedById: opts.actor.id } : {}),
        },
      });
      if (opts.actor) {
        await this.audit.log(opts.actor.id, 'attendance.checkIn', 'Attendance', a.id, { employeeId, date, checkInAt: iso(now) }, tx);
      }
      return toAttendanceDto(a);
    });
  }

  private async performCheckOut(employeeId: string, opts: { date?: string; actor?: StaffPrincipal }): Promise<AttendanceDto> {
    const now = new Date();
    const today = toShopDate(now);
    const requestedDate = opts.date ?? today;
    if (opts.actor) await this.assertEmployeeInBranchScope(employeeId, opts.actor);

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employeeId} FOR UPDATE`;
      const emp = await tx.employee.findUnique({ where: { id: employeeId } });
      if (!emp || !emp.active) throw notFound('Employee');

      let target = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId, date: requestedDate } } });
      if (target?.checkInAt && target.checkOutAt) {
        throw appError(409, 'ALREADY_CHECKED_OUT', opts.actor ? 'Employee has already checked out' : 'You have already checked out today');
      }
      if (!target?.checkInAt && requestedDate === today) {
        const prevDate = addDays(today, -1);
        const prev = await tx.attendance.findUnique({ where: { employeeId_date: { employeeId, date: prevDate } } });
        if (prev?.checkInAt && !prev.checkOutAt) {
          const mins = (now.getTime() - prev.checkInAt.getTime()) / 60000;
          if (mins > 0 && mins <= MAX_SHIFT_MINUTES) {
            target = prev;
          }
        }
      }
      if (!target?.checkInAt) {
        throw appError(409, 'NOT_CHECKED_IN', opts.actor ? 'Check in before checking out' : 'Please check in first');
      }

      await assertMonthsOpen(tx, [target.date, today]);
      const mins = (now.getTime() - target.checkInAt.getTime()) / 60000;
      if (mins <= 0) {
        throw appError(400, 'TIME_ORDER', 'Check-out must be after check-in');
      }
      if (mins > MAX_SHIFT_MINUTES) {
        throw appError(400, 'SHIFT_TOO_LONG', 'Shift exceeded 20 hours; update or clear the stale check-in');
      }

      const updated = await tx.attendance.update({
        where: { id: target.id },
        data: {
          checkOutAt: now,
          ...(opts.actor ? { updatedById: opts.actor.id } : {}),
        },
      });
      if (opts.actor) {
        await this.audit.log(opts.actor.id, 'attendance.checkOut', 'Attendance', updated.id, { employeeId, date: updated.date, checkOutAt: iso(now) }, tx);
      }
      return toAttendanceDto(updated);
    });
  }

  async checkIn(employeeId: string) {
    return this.performCheckIn(employeeId, { source: 'SELF' });
  }

  async checkOut(employeeId: string) {
    return this.performCheckOut(employeeId, {});
  }

  async adminCheckIn(input: AttendanceActionInput, actor: StaffPrincipal) {
    return this.performCheckIn(input.employeeId, { date: input.date, source: 'ADMIN', actor });
  }

  async adminCheckOut(input: AttendanceActionInput, actor: StaffPrincipal) {
    return this.performCheckOut(input.employeeId, { date: input.date, actor });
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

  @Post('check-in')
  @HttpCode(200)
  @Perm('attendance.manage')
  adminCheckIn(@Body(new ZodPipe(attendanceActionSchema)) b: AttendanceActionInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.adminCheckIn(b, s);
  }

  @Post('check-out')
  @HttpCode(200)
  @Perm('attendance.manage')
  adminCheckOut(@Body(new ZodPipe(attendanceActionSchema)) b: AttendanceActionInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.adminCheckOut(b, s);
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
