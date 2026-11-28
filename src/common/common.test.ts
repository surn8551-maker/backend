import { describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { createOrderSchema, hasPermission, LOGIN_ROLES } from '../shared';
import { branchScopeList, canSignIn } from './auth';
import { hashPassword, verifyPassword } from './password';
import { ZodPipe } from './zod.pipe';
import { addDays, istRange } from './util';

describe('password hashing', () => {
  it('verifies the right password and rejects others', async () => {
    const h = await hashPassword('s3cret-pass');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('s3cret-pass', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    expect(await verifyPassword('anything', null)).toBe(false);
  });
});

describe('ZodPipe', () => {
  const pipe = new ZodPipe(createOrderSchema);
  it('returns field errors keyed by dotted path', () => {
    try {
      pipe.transform({ idempotencyKey: 'x', type: 'DINE_IN', billType: 'GST', items: [{ menuItemId: 'a', qty: 0 }] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      const body = (e as BadRequestException).getResponse() as { code: string; fieldErrors: Record<string, string[]> };
      expect(body.code).toBe('VALIDATION');
      expect(Object.keys(body.fieldErrors)).toEqual(expect.arrayContaining(['idempotencyKey', 'items.0.qty']));
    }
  });
  it('rejects client-sent prices (unknown keys are stripped)', () => {
    const out = pipe.transform({
      idempotencyKey: '7f1c5b1e-1d7a-4c56-9a43-3c1d0a2f9b10',
      type: 'TAKEAWAY',
      billType: 'NON_GST',
      items: [{ menuItemId: 'a', qty: 1, pricePaise: 1 }],
      totalPaise: 1,
    }) as Record<string, unknown>;
    expect(out.totalPaise).toBeUndefined();
    expect((out.items as Record<string, unknown>[])[0]!.pricePaise).toBeUndefined();
  });
});

describe('date helpers', () => {
  it('builds IST day bounds and adds days across months', () => {
    expect(istRange('2026-11-20', '2026-11-20').gte.toISOString()).toBe('2026-11-19T18:30:00.000Z');
    expect(addDays('2026-10-04', 60)).toBe('2026-12-03');
  });
});

describe('staff login policy & permissions', () => {
  const openBranch = { id: 'b1', code: '121', name: 'Kukatpally', active: true };
  const closedBranch = { id: 'b2', code: 'LFC', name: 'Main branch', active: false };

  it('allows login only for OWNER, single-branch MANAGER and single-branch CASHIER with an open branch', () => {
    expect(LOGIN_ROLES).toEqual(['OWNER', 'MANAGER', 'CASHIER']);
    expect(canSignIn({ id: '1', name: 'Owner', role: 'OWNER', branch: null })).toBe(true);
    expect(canSignIn({ id: '2', name: 'Cashier', role: 'CASHIER', branch: openBranch })).toBe(true);
    expect(canSignIn({ id: '3', name: 'Cashier Closed', role: 'CASHIER', branch: closedBranch })).toBe(false);
    expect(
      canSignIn({
        id: '3b',
        name: 'Cashier Multi',
        role: 'CASHIER',
        branch: openBranch,
        branches: [{ branch: openBranch }, { branch: { ...closedBranch, active: true } }],
      }),
    ).toBe(false);
    expect(canSignIn({ id: '4', name: 'Manager', role: 'MANAGER', branch: openBranch })).toBe(true);
    expect(canSignIn({ id: '4b', name: 'Manager Closed', role: 'MANAGER', branch: closedBranch })).toBe(false);
    expect(
      canSignIn({
        id: '4c',
        name: 'Manager Multi',
        role: 'MANAGER',
        branch: openBranch,
        branches: [{ branch: openBranch }, { branch: { ...closedBranch, active: true } }],
      }),
    ).toBe(false);
    expect(canSignIn({ id: '5', name: 'Chef', role: 'CHEF', branch: openBranch })).toBe(false);
    expect(canSignIn({ id: '6', name: 'Staff', role: 'STAFF', branch: openBranch })).toBe(false);
  });

  it('blocks multi-branch CASHIER/MANAGER in branchScopeList and restricts single-branch access', () => {
    expect(
      branchScopeList({ id: '2', name: 'Cashier', role: 'CASHIER', username: 'c1', branch: openBranch, branches: [openBranch] }),
    ).toEqual(['b1']);
    expect(
      branchScopeList({ id: '4', name: 'Manager', role: 'MANAGER', username: 'm1', branch: openBranch, branches: [openBranch] }),
    ).toEqual(['b1']);
    expect(() =>
      branchScopeList({
        id: '4',
        name: 'Manager',
        role: 'MANAGER',
        username: 'm1',
        branch: null,
        branches: [openBranch, { id: 'b2', code: 'LFC', name: 'Main branch' }],
      }),
    ).toThrow(/exactly one open branch/);
    expect(() =>
      branchScopeList({ id: '4', name: 'Manager', role: 'MANAGER', username: 'm1', branch: openBranch, branches: [openBranch] }, 'b2'),
    ).toThrow(/do not have access/);
  });

  it('restricts CASHIER and MANAGER permissions appropriately while keeping OWNER-only controls locked', () => {
    expect(hasPermission('CASHIER', 'orders.view')).toBe(true);
    expect(hasPermission('CASHIER', 'orders.payment')).toBe(true);
    expect(hasPermission('CASHIER', 'orders.refund')).toBe(false);
    expect(hasPermission('CASHIER', 'menu.manage')).toBe(false);
    expect(hasPermission('MANAGER', 'orders.view')).toBe(true);
    expect(hasPermission('MANAGER', 'orders.payment')).toBe(true);
    expect(hasPermission('MANAGER', 'orders.kitchen')).toBe(true);
    expect(hasPermission('MANAGER', 'orders.cancel')).toBe(true);
    expect(hasPermission('MANAGER', 'orders.refund')).toBe(true);
    expect(hasPermission('MANAGER', 'menu.manage')).toBe(true);
    expect(hasPermission('MANAGER', 'menu.edit')).toBe(true);
    expect(hasPermission('MANAGER', 'tables.manage')).toBe(false);
    expect(hasPermission('MANAGER', 'customers.view')).toBe(true);
    expect(hasPermission('MANAGER', 'reports.view')).toBe(true);
    expect(hasPermission('MANAGER', 'employees.manage')).toBe(true);
    expect(hasPermission('MANAGER', 'attendance.manage')).toBe(true);
    expect(hasPermission('MANAGER', 'leave.approve')).toBe(true);
    expect(hasPermission('MANAGER', 'payroll.manage')).toBe(true);
    expect(hasPermission('MANAGER', 'settings.manage')).toBe(false);
    expect(hasPermission('MANAGER', 'customers.export')).toBe(false);
    expect(hasPermission('MANAGER', 'marketing.manage')).toBe(false);
    expect(hasPermission('MANAGER', 'integrations.manage')).toBe(false);
    expect(hasPermission('MANAGER', 'branches.manage')).toBe(false);
    expect(hasPermission('CHEF', 'orders.kitchen')).toBe(false);
    expect(hasPermission('OWNER', 'payroll.manage')).toBe(true);
  });
});
