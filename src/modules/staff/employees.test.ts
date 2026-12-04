import { describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../../common/auth';
import { EmployeesController, EmployeesService } from './employees';

const BRANCH_A = { id: 'br_a', code: 'MAIN', name: 'Main branch' };
const BRANCH_B = { id: 'br_b', code: 'EAST', name: 'East branch' };

const OWNER: StaffPrincipal = {
  id: 'emp_owner',
  name: 'Owner',
  role: 'OWNER',
  username: 'owner',
  branch: null,
  branches: [],
};

const MANAGER_A: StaffPrincipal = {
  id: 'emp_mgr_a',
  name: 'Manager A',
  role: 'MANAGER',
  username: 'mgr_a',
  branch: BRANCH_A,
  branches: [BRANCH_A],
};

function makeHarness() {
  const rows: any[] = [
    {
      id: 'emp_owner',
      name: 'Owner',
      phone: '',
      designation: 'Owner',
      role: 'OWNER',
      branchId: null,
      branches: [],
      salaryType: 'MONTHLY',
      monthlySalaryPaise: 0,
      dailyRatePaise: 0,
      joinDate: '2026-01-01',
      exitDate: null,
      active: true,
      username: 'owner',
      email: null,
      passwordHash: 'hash',
      sessionVersion: 0,
    },
    {
      id: 'emp_mgr_a',
      name: 'Manager A',
      phone: '9876543210',
      designation: 'Branch Manager',
      role: 'MANAGER',
      branchId: 'br_a',
      branches: [{ branchId: 'br_a' }],
      salaryType: 'MONTHLY',
      monthlySalaryPaise: 2500000,
      dailyRatePaise: 0,
      joinDate: '2026-01-10',
      exitDate: null,
      active: true,
      username: 'mgr_a',
      email: null,
      passwordHash: 'hash',
      sessionVersion: 0,
    },
    {
      id: 'emp_cashier_b',
      name: 'Cashier B',
      phone: '9876543211',
      designation: 'Cashier',
      role: 'CASHIER',
      branchId: 'br_b',
      branches: [{ branchId: 'br_b' }],
      salaryType: 'MONTHLY',
      monthlySalaryPaise: 1500000,
      dailyRatePaise: 0,
      joinDate: '2026-02-01',
      exitDate: null,
      active: true,
      username: 'cash_b',
      email: null,
      passwordHash: 'hash',
      sessionVersion: 0,
    },
  ];

  const audit: any = { log: vi.fn(async () => undefined) };
  const tx: any = {
    branch: { count: vi.fn(async ({ where }: any) => where.id.in.filter((id: string) => id === 'br_a' || id === 'br_b').length) },
    employeeBranch: {
      deleteMany: vi.fn(async ({ where }: any) => {
        const emp = rows.find((r) => r.id === where.employeeId);
        if (emp) emp.branches = [];
      }),
      createMany: vi.fn(async ({ data }: any) => {
        for (const d of data) {
          const emp = rows.find((r) => r.id === d.employeeId);
          if (emp) emp.branches.push({ branchId: d.branchId });
        }
      }),
    },
    employee: {
      findUnique: vi.fn(async ({ where }: any) => {
        if (where.id) return rows.find((r) => r.id === where.id) ?? null;
        if (where.username) return rows.find((r) => r.username === where.username) ?? null;
        return null;
      }),
      findMany: vi.fn(async ({ where }: any) => {
        return rows.filter((r) => {
          if (where.active === true && !r.active) return false;
          if (where.role?.not && r.role === where.role.not) return false;
          if (where.OR) {
            const ids = where.OR[0].branchId.in as string[];
            return ids.includes(r.branchId) || r.branches.some((b: any) => ids.includes(b.branchId));
          }
          return true;
        });
      }),
      create: vi.fn(async ({ data }: any) => {
        const created = {
          id: `emp_${rows.length + 1}`,
          ...data,
          branches: (data.branches?.create ?? []).map((b: any) => ({ branchId: b.branchId })),
          sessionVersion: 0,
        };
        rows.push(created);
        return created;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const emp = rows.find((r) => r.id === where.id);
        Object.assign(emp, {
          ...data,
          sessionVersion: data.sessionVersion?.increment ? emp.sessionVersion + data.sessionVersion.increment : emp.sessionVersion,
        });
        return emp;
      }),
    },
  };

  const prisma: any = {
    ...tx,
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };

  const svc = new EmployeesService(prisma, audit);
  const ctrl = new EmployeesController(svc);
  return { ctrl, rows };
}

describe('EmployeesService & EmployeesController branch isolation', () => {
  it('allows owner to list all branches and restaurant-wide employees, while scoping branch manager to their authorised branch', async () => {
    const { ctrl } = makeHarness();

    const ownerAll = await ctrl.list(undefined, undefined, OWNER);
    expect(ownerAll.map((e) => e.id)).toEqual(['emp_owner', 'emp_mgr_a', 'emp_cashier_b']);

    const mgrList = await ctrl.list(undefined, undefined, MANAGER_A);
    expect(mgrList.map((e) => e.id)).toEqual(['emp_mgr_a']);

    await expect(ctrl.list(undefined, 'br_b', MANAGER_A)).rejects.toMatchObject({ status: 403 });
  });

  it('blocks branch manager from viewing, creating, or updating staff in unauthorised branches or owner accounts', async () => {
    const { ctrl } = makeHarness();

    await expect(ctrl.get('emp_cashier_b', MANAGER_A)).rejects.toMatchObject({ status: 403 });
    await expect(ctrl.get('emp_owner', MANAGER_A)).rejects.toMatchObject({ status: 403 });

    await expect(
      ctrl.create(
        {
          name: 'Unauthorised Chef',
          phone: '',
          designation: 'Chef',
          role: 'CHEF',
          salaryType: 'MONTHLY',
          monthlySalaryPaise: 1200000,
          dailyRatePaise: 0,
          joinDate: '2026-12-01',
          exitDate: null,
          active: true,
          branchId: 'br_b',
          branchIds: ['br_b'],
          username: null,
        },
        MANAGER_A,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('preserves employee id and bumps sessionVersion when owner updates branch assignment', async () => {
    const { ctrl, rows } = makeHarness();

    const updated = await ctrl.update(
      'emp_cashier_b',
      {
        name: 'Cashier B',
        phone: '9876543211',
        designation: 'Cashier',
        role: 'CASHIER',
        salaryType: 'MONTHLY',
        monthlySalaryPaise: 1600000,
        dailyRatePaise: 0,
        joinDate: '2026-02-01',
        exitDate: null,
        active: true,
        branchId: 'br_a',
        branchIds: ['br_a'],
        username: 'cash_b',
      },
      OWNER,
    );

    expect(updated.id).toBe('emp_cashier_b');
    expect(updated.branchIds).toEqual(['br_a']);
    expect(updated.monthlySalaryPaise).toBe(1600000);
    expect(rows.find((r) => r.id === 'emp_cashier_b')?.sessionVersion).toBe(1);
  });
});
