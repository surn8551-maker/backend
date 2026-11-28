import { Body, Controller, Get, Injectable, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import type { Employee } from '@prisma/client';
import { employeeSchema, hasPermission, LOGIN_ROLES, type EmployeeDto, type EmployeeInput } from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { hashPassword } from '../../common/password';

type EmployeeWithBranches = Employee & { branches?: { branchId: string }[] };

export function employeeBranchIds(e: EmployeeWithBranches): string[] {
  const ids = new Set<string>();
  for (const b of e.branches ?? []) ids.add(b.branchId);
  if (e.branchId) ids.add(e.branchId);
  return [...ids];
}

export function toEmployeeDto(e: EmployeeWithBranches, showSalary: boolean): EmployeeDto {
  const branchIds = e.role === 'OWNER' ? [] : employeeBranchIds(e);
  return {
    id: e.id,
    branchId: branchIds[0] ?? null,
    branchIds,
    name: e.name,
    phone: e.phone,
    designation: e.designation,
    role: e.role,
    salaryType: showSalary ? e.salaryType : null,
    monthlySalaryPaise: showSalary ? e.monthlySalaryPaise : null,
    dailyRatePaise: showSalary ? e.dailyRatePaise : null,
    joinDate: e.joinDate,
    exitDate: e.exitDate,
    active: e.active,
    username: e.username,
    email: e.email ?? null,
    hasLogin: Boolean((e.username || e.email) && e.passwordHash),
  };
}

@Injectable()
export class EmployeesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async get(id: string): Promise<EmployeeWithBranches> {
    const e = await this.prisma.employee.findUnique({ where: { id }, include: { branches: true } });
    if (!e) throw notFound('Employee');
    return e;
  }

  /** Ensures a non-owner staff manager only accesses employees in their assigned branches. */
  assertCanAccessEmployee(actor: StaffPrincipal, target: EmployeeWithBranches) {
    if (actor.role === 'OWNER') return;
    if (target.role === 'OWNER') throw appError(403, 'FORBIDDEN', 'Only the owner can manage owner accounts');
    const allowed = new Set(actor.branches.map((b) => b.id));
    const targetIds = employeeBranchIds(target);
    if (!targetIds.some((id) => allowed.has(id))) {
      throw appError(403, 'FORBIDDEN', 'You do not have access to this employee');
    }
  }

  private resolveBranchIds(input: EmployeeInput): string[] {
    if (input.role === 'OWNER') return [];
    const raw = input.branchIds !== undefined ? input.branchIds : input.branchId ? [input.branchId] : [];
    return [...new Set(raw.filter(Boolean))];
  }

  private async checkLoginAndBranches(input: EmployeeInput, branchIds: string[], actor: StaffPrincipal, excludeId?: string) {
    if (branchIds.length > 0) {
      const found = await this.prisma.branch.count({ where: { id: { in: branchIds } } });
      if (found !== branchIds.length) {
        throw appError(400, 'VALIDATION', 'Choose valid branches', { fieldErrors: { branchIds: ['Unknown branch'] } });
      }
    }
    if (actor.role !== 'OWNER') {
      const allowed = new Set(actor.branches.map((b) => b.id));
      if (branchIds.length === 0 || branchIds.some((id) => !allowed.has(id))) {
        throw appError(403, 'FORBIDDEN', 'You can only assign staff to your authorised branches');
      }
    }
    if (input.role === 'CASHIER' && branchIds.length !== 1) {
      throw appError(400, 'VALIDATION', 'A cashier must be assigned to exactly one branch', {
        fieldErrors: { branchIds: ['Choose exactly one branch for a cashier'], branchId: ['Choose exactly one branch for a cashier'] },
      });
    }
    if (!input.username) return;
    if (!LOGIN_ROLES.includes(input.role)) {
      throw appError(400, 'VALIDATION', 'Only Owner, Manager and Cashier roles can have a login', {
        fieldErrors: { role: ['Only Owner, Manager and Cashier can have a login'] },
      });
    }
    if ((input.role === 'CASHIER' || input.role === 'MANAGER') && branchIds.length !== 1) {
      throw appError(400, 'VALIDATION', `A ${input.role.toLowerCase()} login must be assigned to exactly one branch`, {
        fieldErrors: { branchIds: ['Choose exactly one branch'], branchId: ['Choose exactly one branch'] },
      });
    }
    if (input.role !== 'OWNER' && branchIds.length === 0) {
      throw appError(400, 'VALIDATION', 'Choose at least one branch for this login', { fieldErrors: { branchIds: ['Required for a login'], branchId: ['Required for a login'] } });
    }
    const clash = await this.prisma.employee.findUnique({ where: { username: input.username } });
    if (clash && clash.id !== excludeId) {
      throw appError(409, 'CONFLICT', 'This username is already taken', { fieldErrors: { username: ['Username already taken'] } });
    }
  }

  private guardEdit(actor: StaffPrincipal, input: EmployeeInput, branchIds: string[], target?: EmployeeWithBranches) {
    if (actor.role !== 'OWNER' && (input.role === 'OWNER' || target?.role === 'OWNER')) {
      throw appError(403, 'FORBIDDEN', 'Only the owner can manage owner accounts');
    }
    if (target) this.assertCanAccessEmployee(actor, target);
    if (target && target.id === actor.id && (!input.active || input.role !== target.role)) {
      throw appError(400, 'SELF_LOCKOUT', 'You cannot deactivate yourself or change your own role');
    }
    if (target && target.id === actor.id && actor.role !== 'OWNER') {
      const actorSet = new Set(actor.branches.map((b) => b.id));
      if (!branchIds.some((id) => actorSet.has(id))) {
        throw appError(400, 'SELF_LOCKOUT', 'You cannot remove your own branch access');
      }
    }
  }

  async list(includeInactive: boolean, actor: StaffPrincipal, requestedBranchId?: string): Promise<EmployeeDto[]> {
    const canSalary = hasPermission(actor.role, 'payroll.manage');
    const branchIds = actor.role === 'OWNER' ? (requestedBranchId ? [requestedBranchId] : undefined) : branchScopeList(actor, requestedBranchId);
    const rows = await this.prisma.employee.findMany({
      where: {
        ...(includeInactive ? {} : { active: true }),
        ...(branchIds
          ? {
              role: { not: 'OWNER' },
              OR: [{ branchId: { in: branchIds } }, { branches: { some: { branchId: { in: branchIds } } } }],
            }
          : {}),
      },
      include: { branches: true },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
    return rows.map((e) => toEmployeeDto(e, canSalary));
  }

  async create(input: EmployeeInput, actor: StaffPrincipal): Promise<EmployeeDto> {
    const branchIds = this.resolveBranchIds(input);
    this.guardEdit(actor, input, branchIds);
    await this.checkLoginAndBranches(input, branchIds, actor);
    const canSalary = hasPermission(actor.role, 'payroll.manage');
    if (input.username && !input.password) {
      throw appError(400, 'VALIDATION', 'Set a password for the login', { fieldErrors: { password: ['Required when username is set'] } });
    }
    const passwordHash = input.username && input.password ? await hashPassword(input.password) : null;
    const e = await this.prisma.$transaction(async (tx) => {
      const created = await tx.employee.create({
        data: {
          name: input.name,
          phone: input.phone,
          designation: input.designation,
          role: input.role,
          branchId: branchIds[0] ?? null,
          joinDate: input.joinDate,
          exitDate: input.exitDate || null,
          active: input.active,
          username: input.username || null,
          passwordHash,
          ...(canSalary ? { salaryType: input.salaryType, monthlySalaryPaise: input.monthlySalaryPaise, dailyRatePaise: input.dailyRatePaise } : {}),
          ...(branchIds.length ? { branches: { create: branchIds.map((branchId) => ({ branchId })) } } : {}),
        },
        include: { branches: true },
      });
      await this.audit.log(actor.id, 'employee.create', 'Employee', created.id, { role: created.role, branchIds }, tx);
      return created;
    });
    return toEmployeeDto(e, canSalary);
  }

  async update(id: string, input: EmployeeInput, actor: StaffPrincipal): Promise<EmployeeDto> {
    const before = await this.get(id);
    // Preserve existing OWNER credentials/branch unaltered when editing non-login owner details unless explicitly provided.
    const branchIds = this.resolveBranchIds(input);
    this.guardEdit(actor, input, branchIds, before);
    await this.checkLoginAndBranches(input, branchIds, actor, id);
    const canSalary = hasPermission(actor.role, 'payroll.manage');
    const username = input.role === 'OWNER' ? before.username : input.username || null;
    const hasAuthId = Boolean(username || before.email);
    if (hasAuthId && !before.passwordHash && !input.password) {
      throw appError(400, 'VALIDATION', 'Set a password for the login', { fieldErrors: { password: ['Required for a new login'] } });
    }
    const prevBranches = employeeBranchIds(before).sort().join(',');
    const nextBranches = [...branchIds].sort().join(',');
    // Any change to credentials, role, branches or active status invalidates existing sessions.
    const revoke =
      Boolean(input.password) ||
      before.role !== input.role ||
      before.active !== input.active ||
      before.username !== username ||
      prevBranches !== nextBranches;
    const passwordHash = input.password && hasAuthId ? await hashPassword(input.password) : undefined;

    const e = await this.prisma.$transaction(async (tx) => {
      await tx.employeeBranch.deleteMany({ where: { employeeId: id } });
      if (branchIds.length) {
        await tx.employeeBranch.createMany({ data: branchIds.map((branchId) => ({ employeeId: id, branchId })) });
      }
      const updated = await tx.employee.update({
        where: { id },
        data: {
          name: input.name,
          phone: input.phone,
          designation: input.designation,
          role: input.role,
          branchId: branchIds[0] ?? null,
          joinDate: input.joinDate,
          exitDate: input.exitDate || null,
          active: input.active,
          username,
          ...(hasAuthId ? {} : { passwordHash: null }),
          ...(passwordHash ? { passwordHash } : {}),
          ...(revoke ? { sessionVersion: { increment: 1 } } : {}),
          ...(canSalary ? { salaryType: input.salaryType, monthlySalaryPaise: input.monthlySalaryPaise, dailyRatePaise: input.dailyRatePaise } : {}),
        },
        include: { branches: true },
      });
      await this.audit.log(actor.id, 'employee.update', 'Employee', id, {
        role: [before.role, updated.role],
        active: [before.active, updated.active],
        branchIds: [employeeBranchIds(before), branchIds],
        passwordChanged: Boolean(input.password),
        ...(canSalary && before.monthlySalaryPaise !== updated.monthlySalaryPaise ? { monthlySalaryPaise: [before.monthlySalaryPaise, updated.monthlySalaryPaise] } : {}),
      }, tx);
      return updated;
    });
    return toEmployeeDto(e, canSalary);
  }
}

@Controller('admin/employees')
@UseGuards(StaffGuard)
export class EmployeesController {
  constructor(private readonly svc: EmployeesService) {}

  /** Lightweight list for pickers (attendance, leave) — any manager-level role, scoped to their branches. */
  @Get()
  @Perm('employees.manage', 'attendance.manage', 'leave.approve', 'payroll.manage')
  list(@Query('includeInactive') includeInactive: string | undefined, @Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.list(includeInactive === 'true', s, branchId);
  }

  @Get(':id')
  @Perm('employees.manage')
  async get(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    const emp = await this.svc.get(id);
    this.svc.assertCanAccessEmployee(s, emp);
    return toEmployeeDto(emp, hasPermission(s.role, 'payroll.manage'));
  }

  @Post()
  @Perm('employees.manage')
  create(@Body(new ZodPipe(employeeSchema)) b: z.infer<typeof employeeSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.create(b, s);
  }

  @Put(':id')
  @Perm('employees.manage')
  update(@Param('id') id: string, @Body(new ZodPipe(employeeSchema)) b: z.infer<typeof employeeSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.update(id, b, s);
  }
}
