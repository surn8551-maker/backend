import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../../common/auth';
import { AttendanceService } from './attendance';

function makeAttendanceHarness(opts: {
  employees?: Array<{ id: string; role: string; active: boolean; branchId: string | null; branchIds?: string[] }>;
  initial?: Array<any>;
  lockedMonths?: string[];
} = {}) {
  const rows = [...(opts.initial ?? [])];
  const employees = new Map(
    (opts.employees ?? [{ id: 'emp_1', role: 'CHEF', active: true, branchId: 'br_1', branchIds: ['br_1'] }]).map((e) => [
      e.id,
      { ...e, branches: (e.branchIds ?? (e.branchId ? [e.branchId] : [])).map((branchId) => ({ branchId })) },
    ]),
  );
  const locked = new Set(opts.lockedMonths ?? []);
  const audit: any = { log: vi.fn(async () => undefined) };

  const tx: any = {
    $queryRaw: vi.fn(async () => []),
    employee: {
      findUnique: vi.fn(async ({ where }: any) => employees.get(where.id) ?? null),
    },
    payrollRun: {
      findFirst: vi.fn(async ({ where }: any) => {
        const hit = (where.month?.in ?? []).find((m: string) => locked.has(m));
        return hit ? { month: hit, status: 'LOCKED' } : null;
      }),
    },
    attendance: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.employeeId_date) {
          return rows.find((r) => r.employeeId === where.employeeId_date.employeeId && r.date === where.employeeId_date.date) ?? null;
        }
        return rows.find((r) => r.id === where.id) ?? null;
      }),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const cur = rows.find((r) => r.employeeId === where.employeeId_date.employeeId && r.date === where.employeeId_date.date);
        if (cur) {
          Object.assign(cur, update);
          return cur;
        }
        const row = { id: `att_${rows.length + 1}`, note: null, ...create };
        rows.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const cur = rows.find((r) => r.id === where.id);
        Object.assign(cur, data);
        return cur;
      }),
      findMany: vi.fn(async () => rows),
    },
  };

  const prisma: any = {
    ...tx,
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };

  return { svc: new AttendanceService(prisma, audit), rows, audit };
}

const managerBr1: StaffPrincipal = {
  id: 'mgr_1',
  name: 'Manager 1',
  role: 'MANAGER',
  username: 'mgr1',
  branch: { id: 'br_1', code: 'LFC', name: 'LFC' },
  branches: [{ id: 'br_1', code: 'LFC', name: 'LFC' }],
};

describe('AttendanceService Check In / Check Out', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('saves server check-in and check-out timestamps automatically and prevents duplicate actions', async () => {
    vi.useFakeTimers();
    const { svc } = makeAttendanceHarness();

    vi.setSystemTime(new Date('2026-11-28T09:15:00+05:30'));
    const checkedIn = await svc.adminCheckIn({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1);
    expect(checkedIn.status).toBe('PRESENT');
    expect(checkedIn.source).toBe('ADMIN');
    expect(checkedIn.checkInAt).toBe(new Date('2026-11-28T09:15:00+05:30').toISOString());
    expect(checkedIn.checkOutAt).toBeNull();

    await expect(svc.adminCheckIn({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1)).rejects.toMatchObject({
      status: 409,
      response: { code: 'ALREADY_CHECKED_IN' },
    });

    vi.setSystemTime(new Date('2026-11-28T17:45:00+05:30'));
    const checkedOut = await svc.adminCheckOut({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1);
    expect(checkedOut.checkOutAt).toBe(new Date('2026-11-28T17:45:00+05:30').toISOString());

    await expect(svc.adminCheckOut({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1)).rejects.toMatchObject({
      status: 409,
      response: { code: 'ALREADY_CHECKED_OUT' },
    });
  });

  it('prevents checkout without check-in and supports overnight shifts across midnight', async () => {
    vi.useFakeTimers();
    const { svc } = makeAttendanceHarness();

    vi.setSystemTime(new Date('2026-11-28T21:00:00+05:30'));
    await expect(svc.adminCheckOut({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1)).rejects.toMatchObject({
      status: 409,
      response: { code: 'NOT_CHECKED_IN' },
    });

    await svc.adminCheckIn({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1);

    vi.setSystemTime(new Date('2026-11-29T02:15:00+05:30'));
    // Cannot start a new check-in while overnight shift is still open
    await expect(svc.adminCheckIn({ employeeId: 'emp_1', date: '2026-11-29' }, managerBr1)).rejects.toMatchObject({
      status: 409,
      response: { code: 'ACTIVE_OVERNIGHT_SHIFT' },
    });

    // Checking out on today's date closes yesterday's open overnight shift cleanly
    const out = await svc.adminCheckOut({ employeeId: 'emp_1', date: '2026-11-29' }, managerBr1);
    expect(out.date).toBe('2026-11-28');
    expect(out.checkOutAt).toBe(new Date('2026-11-29T02:15:00+05:30').toISOString());
  });

  it('preserves approved leave, payroll locking, and branch isolation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T10:00:00+05:30'));

    const leaveHarness = makeAttendanceHarness({
      initial: [{ id: 'att_l1', employeeId: 'emp_1', date: '2026-11-28', status: 'CASUAL_LEAVE', checkInAt: null, checkOutAt: null, note: 'Leave lr_1', source: 'LEAVE' }],
    });
    await expect(leaveHarness.svc.adminCheckIn({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1)).rejects.toMatchObject({
      status: 409,
      response: { code: 'ON_LEAVE' },
    });

    const lockedHarness = makeAttendanceHarness({ lockedMonths: ['2026-11'] });
    await expect(lockedHarness.svc.adminCheckIn({ employeeId: 'emp_1', date: '2026-11-28' }, managerBr1)).rejects.toMatchObject({
      status: 409,
      response: { code: 'PAYROLL_LOCKED' },
    });

    const branchHarness = makeAttendanceHarness({
      employees: [{ id: 'emp_other', role: 'CHEF', active: true, branchId: 'br_2', branchIds: ['br_2'] }],
    });
    await expect(branchHarness.svc.adminCheckIn({ employeeId: 'emp_other', date: '2026-11-28' }, managerBr1)).rejects.toMatchObject({
      status: 403,
      response: { code: 'FORBIDDEN' },
    });
  });
});
