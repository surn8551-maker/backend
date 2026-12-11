import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { CookieOptions, Request, Response } from 'express';
import { hasPermission, LOGIN_ROLES, type BranchRef, type Permission, type Role } from '../shared';
import { config } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { appError } from './errors';

export const CUSTOMER_COOKIE = 'lfc_c';
export const CHECKOUT_OTP_COOKIE = 'lfc_chk';
export const STAFF_COOKIE = 'lfc_s';
const CUSTOMER_TTL_S = 60 * 60 * 24 * 30;
const CHECKOUT_OTP_TTL_S = 60 * 30;
const STAFF_TTL_S = 60 * 60 * 12;

export interface CustomerPrincipal {
  id: string;
}
export interface StaffPrincipal {
  id: string;
  name: string;
  role: Role;
  username: string;
  /** Single assigned branch (null = all branches for owner, or when assigned to multiple). */
  branch: BranchRef | null;
  /** Authorised active branches for non-owner staff (empty for owner). */
  branches: BranchRef[];
  isDeveloper?: boolean;
}

export function isDeveloperAccount(s: Pick<StaffPrincipal, 'role' | 'username'>): boolean {
  if (s.role !== 'OWNER') return false;
  if (config.DEVELOPER_USERNAMES.length === 0) return false;
  return config.DEVELOPER_USERNAMES.includes(s.username.toLowerCase());
}

/**
 * Branch IDs allowed for a staff request.
 * - Owner: undefined means all branches; if requested is set, returns [requested].
 * - Staff: only their active assigned branches; requesting an unassigned/closed branch throws 403.
 */
export function branchScopeList(s: StaffPrincipal, requested?: string): string[] | undefined {
  if (s.role === 'OWNER') return requested ? [requested] : undefined;
  const allowed = s.branches.map((b) => b.id);
  if (!allowed.length) throw appError(403, 'FORBIDDEN', 'Your login has no active branch assigned');
  if ((s.role === 'CASHIER' || s.role === 'MANAGER') && allowed.length !== 1) {
    throw appError(403, 'FORBIDDEN', 'Staff login must be assigned to exactly one open branch');
  }
  if (requested) {
    if (!allowed.includes(requested)) throw appError(403, 'FORBIDDEN', 'You do not have access to this branch');
    return [requested];
  }
  return allowed;
}

/** Prisma where fragment for branch-scoped queries. */
export function branchWhere(branchIds: string[] | undefined): { branchId?: string | { in: string[] } } {
  if (!branchIds) return {};
  if (branchIds.length === 1) return { branchId: branchIds[0] };
  return { branchId: { in: branchIds } };
}

/** Ensures a non-owner staff member is authorised for the given branch ID. */
export function assertBranchAccess(s: StaffPrincipal, branchId: string): void {
  if (s.role === 'OWNER') return;
  if (!s.branches.some((b) => b.id === branchId)) {
    throw appError(403, 'FORBIDDEN', 'You do not have access to this branch');
  }
}

/** Single-branch filter for legacy callers; prefer branchScopeList for multi-branch staff. */
export function branchScope(s: StaffPrincipal, requested?: string): string | undefined {
  const list = branchScopeList(s, requested);
  return list?.[0];
}

type AuthedRequest = Request & { customer?: CustomerPrincipal; staff?: StaffPrincipal };

const baseCookie = (): CookieOptions => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: config.COOKIE_SECURE,
  path: '/',
});

export async function setCustomerSession(jwt: JwtService, res: Response, customerId: string) {
  const token = await jwt.signAsync({ sub: customerId, typ: 'c' }, { secret: config.JWT_CUSTOMER_SECRET, expiresIn: CUSTOMER_TTL_S });
  res.cookie(CUSTOMER_COOKIE, token, { ...baseCookie(), maxAge: CUSTOMER_TTL_S * 1000 });
}

export async function setCheckoutOtpCookie(jwt: JwtService, res: Response, customerId: string) {
  const token = await jwt.signAsync({ sub: customerId, typ: 'chk' }, { secret: config.JWT_CUSTOMER_SECRET, expiresIn: CHECKOUT_OTP_TTL_S });
  res.cookie(CHECKOUT_OTP_COOKIE, token, { ...baseCookie(), maxAge: CHECKOUT_OTP_TTL_S * 1000 });
}

export async function hasValidCheckoutOtp(jwt: JwtService, req: Request, customerId: string): Promise<boolean> {
  const token = req.cookies?.[CHECKOUT_OTP_COOKIE] as string | undefined;
  if (!token) return false;
  try {
    const p = await jwt.verifyAsync<{ sub: string; typ: string }>(token, { secret: config.JWT_CUSTOMER_SECRET });
    return p.typ === 'chk' && p.sub === customerId;
  } catch {
    return false;
  }
}

export async function setStaffSession(jwt: JwtService, res: Response, staffId: string, sessionVersion: number) {
  const token = await jwt.signAsync({ sub: staffId, typ: 's', v: sessionVersion }, { secret: config.JWT_STAFF_SECRET, expiresIn: STAFF_TTL_S });
  res.cookie(STAFF_COOKIE, token, { ...baseCookie(), maxAge: STAFF_TTL_S * 1000 });
}

export function clearCookie(res: Response, name: string) {
  res.clearCookie(name, baseCookie());
}

/** Requires a valid customer session cookie. */
@Injectable()
export class CustomerGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = req.cookies?.[CUSTOMER_COOKIE] as string | undefined;
    if (!token) throw appError(401, 'UNAUTHENTICATED', 'Please verify your mobile number');
    try {
      const p = await this.jwt.verifyAsync<{ sub: string; typ: string }>(token, { secret: config.JWT_CUSTOMER_SECRET });
      if (p.typ !== 'c') throw new Error('wrong token type');
      req.customer = { id: p.sub };
      return true;
    } catch {
      throw appError(401, 'SESSION_EXPIRED', 'Your session expired. Please verify again.');
    }
  }
}

const PERM_KEY = 'lfc:perm';
/** Restrict a staff route to roles holding this permission (see @lfc/shared PERMISSIONS). */
export const Perm = (...perms: Permission[]) => SetMetadata(PERM_KEY, perms);

type BranchRow = BranchRef & { active: boolean };

interface LoginEmployee {
  id: string;
  name: string;
  role: Role;
  branch: BranchRow | null;
  branches?: { branch: BranchRow }[];
}

export function assignedActiveBranches(e: LoginEmployee): BranchRow[] {
  const map = new Map<string, BranchRow>();
  for (const eb of e.branches ?? []) {
    if (eb.branch.active) map.set(eb.branch.id, eb.branch);
  }
  if (e.branch?.active) map.set(e.branch.id, e.branch);
  return [...map.values()];
}

function assignedBranchCount(e: LoginEmployee): number {
  const ids = new Set<string>();
  for (const eb of e.branches ?? []) ids.add(eb.branch.id);
  if (e.branch) ids.add(e.branch.id);
  return ids.size;
}

/** Authorised login roles may sign in; CASHIER and MANAGER require exactly one assigned open branch. */
export function canSignIn(e: LoginEmployee): boolean {
  if (!LOGIN_ROLES.includes(e.role)) return false;
  if (e.role === 'OWNER') return true;
  if (e.role === 'CASHIER' || e.role === 'MANAGER') {
    return assignedBranchCount(e) === 1 && assignedActiveBranches(e).length === 1;
  }
  return assignedActiveBranches(e).length > 0;
}

export function toPrincipal(e: LoginEmployee & { username: string }): StaffPrincipal {
  if (e.role === 'OWNER') {
    return {
      id: e.id,
      name: e.name,
      role: e.role,
      username: e.username,
      branch: null,
      branches: [],
      isDeveloper: isDeveloperAccount({ role: e.role, username: e.username }),
    };
  }
  const active = assignedActiveBranches(e).map((b) => ({ id: b.id, code: b.code, name: b.name }));
  return {
    id: e.id,
    name: e.name,
    role: e.role,
    username: e.username,
    branch: active.length === 1 ? active[0]! : null,
    branches: active,
  };
}

/**
 * Requires a valid staff session. Loads the employee on every request so deactivation,
 * role changes, branch changes, closed branches and password resets (sessionVersion) take effect immediately.
 * If several permissions are listed, any one of them is sufficient.
 */
@Injectable()
export class StaffGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = req.cookies?.[STAFF_COOKIE] as string | undefined;
    if (!token) throw appError(401, 'UNAUTHENTICATED', 'Please sign in');
    let payload: { sub: string; typ: string; v: number };
    try {
      payload = await this.jwt.verifyAsync(token, { secret: config.JWT_STAFF_SECRET });
      if (payload.typ !== 's') throw new Error('wrong token type');
    } catch {
      throw appError(401, 'SESSION_EXPIRED', 'Your session expired. Please sign in again.');
    }
    const emp = await this.prisma.employee.findUnique({
      where: { id: payload.sub },
      include: { branch: true, branches: { include: { branch: true } } },
    });
    const loginId = emp?.username ?? emp?.email;
    if (!emp || !emp.active || !loginId || emp.sessionVersion !== payload.v) {
      throw appError(401, 'SESSION_EXPIRED', 'Your session is no longer valid. Please sign in again.');
    }
    if (!canSignIn(emp)) throw appError(401, 'SESSION_EXPIRED', 'Your assigned branch is closed or login is inactive. Please ask the owner.');
    req.staff = toPrincipal({ ...emp, username: loginId });
    const perms = this.reflector.getAllAndOverride<Permission[] | undefined>(PERM_KEY, [ctx.getHandler(), ctx.getClass()]);
    if (perms?.length && !perms.some((p) => hasPermission(emp.role, p))) {
      throw appError(403, 'FORBIDDEN', 'You do not have permission for this action');
    }
    return true;
  }
}

export const CurrentCustomer = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): CustomerPrincipal => ctx.switchToHttp().getRequest<AuthedRequest>().customer!,
);
export const CurrentStaff = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): StaffPrincipal => ctx.switchToHttp().getRequest<AuthedRequest>().staff!,
);
