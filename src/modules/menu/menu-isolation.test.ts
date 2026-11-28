import { describe, expect, it, vi } from 'vitest';
import { MenuService, offersAt } from './menu';
import { EmployeesService } from '../staff/employees';
import type { StaffPrincipal } from '../../common/auth';

const lfcBranch = { id: 'main', code: 'LFC', name: 'Main branch', isMain: true, active: true };
const kukatpallyBranch = { id: 'b-121', code: '121', name: 'Kukatpally', isMain: false, active: true };

const manager121: StaffPrincipal = {
  id: 'm-121',
  name: 'Kukatpally Manager',
  role: 'MANAGER',
  username: 'mgr121',
  branch: kukatpallyBranch,
  branches: [kukatpallyBranch],
};

const owner: StaffPrincipal = {
  id: 'o1',
  name: 'Owner',
  role: 'OWNER',
  username: 'owner',
  branch: null,
  branches: [],
};

function makeMenuService() {
  const items = new Map<string, any>([
    ['shared-1', { id: 'shared-1', categoryId: 'c1', branchId: null, name: 'Shared Dosa', description: '', pricePaise: 10000, isVeg: true, available: true, imageUrl: null, sortOrder: 0, deletedAt: null }],
    ['lfc-only', { id: 'lfc-only', categoryId: 'c1', branchId: 'main', name: 'LFC Special', description: '', pricePaise: 14000, isVeg: true, available: true, imageUrl: null, sortOrder: 1, deletedAt: null }],
    ['b121-only', { id: 'b121-only', categoryId: 'c2', branchId: 'b-121', name: 'Kukatpally Biryani', description: '', pricePaise: 22000, isVeg: false, available: true, imageUrl: null, sortOrder: 2, deletedAt: null }],
  ]);

  const categories = [
    { id: 'c1', branchId: 'main', name: 'Main Starters', sortOrder: 0, active: true, deletedAt: null, items: [items.get('shared-1'), items.get('lfc-only')] },
    { id: 'c2', branchId: 'b-121', name: 'Biryani', sortOrder: 1, active: true, deletedAt: null, items: [items.get('b121-only')] },
    { id: 'c-shared', branchId: null, name: 'Legacy Shared', sortOrder: 2, active: true, deletedAt: null, items: [] },
  ];

  const prisma: any = {
    category: {
      findFirst: vi.fn(async ({ where }: any) => {
        if (where.id) return categories.find((c) => c.id === where.id) ?? null;
        if (where.name) return categories.find((c) => c.branchId === where.branchId && c.name.toLowerCase() === where.name.equals.toLowerCase() && c.id !== where.NOT?.id) ?? null;
        return null;
      }),
      findMany: vi.fn(async ({ where }: any) => categories.filter((c) => !where.branchId || c.branchId === where.branchId)),
      create: vi.fn(async ({ data }: any) => ({ id: 'new-cat', ...data })),
      update: vi.fn(async ({ where, data }: any) => ({ ...categories.find((c) => c.id === where.id), ...data })),
    },
    menuItem: {
      findFirst: vi.fn(async ({ where }: any) => items.get(where.id) ?? null),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }: any) => ({ id: 'new-item', ...data })),
      update: vi.fn(async ({ where, data }: any) => ({ ...items.get(where.id), ...data })),
    },
    branchMenuItem: { findMany: vi.fn(async () => []) },
    offer: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async ({ where }: any) =>
        where.id === 'global-offer'
          ? { id: 'global-offer', branchId: null, name: 'Global', type: 'PERCENT', value: 10, itemId: null, categoryId: null, startsAt: null, endsAt: null, active: true, createdAt: new Date() }
          : null,
      ),
      create: vi.fn(async ({ data }: any) => ({ id: 'new-offer', ...data, createdAt: new Date() })),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  };
  const branches: any = {
    get: vi.fn(async (id: string) => (id === 'b-121' ? kukatpallyBranch : lfcBranch)),
    byCode: vi.fn(async (code?: string) => (code === '121' ? kukatpallyBranch : lfcBranch)),
    main: vi.fn(async () => lfcBranch),
  };
  const audit: any = { log: vi.fn(async () => undefined) };
  const uploads: any = { removeIfOwned: vi.fn(async () => undefined) };
  return { svc: new MenuService(prisma, audit, uploads, branches), prisma };
}

describe('Strict branch-data isolation (LFC vs Kukatpally 121)', () => {
  const baseInput = { categoryId: 'c1', name: 'Test', description: '', pricePaise: 12000, isVeg: true, available: true, imageUrl: '', sortOrder: 0 };

  it('does not inherit LFC items, shared items, or empty categories in Kukatpally (121) public or admin menus', async () => {
    const { svc } = makeMenuService();
    const kukatpallyPublic = await svc.publicMenu('121');
    expect(kukatpallyPublic.categories.map((c) => c.name)).toEqual(['Biryani']);
    expect(kukatpallyPublic.categories[0]!.items.map((i) => i.name)).toEqual(['Kukatpally Biryani']);

    const lfcPublic = await svc.publicMenu('LFC');
    expect(lfcPublic.categories.map((c) => c.name)).toEqual(['Main Starters']);
    expect(lfcPublic.categories[0]!.items.map((i) => i.name)).toEqual(['LFC Special']);

    const kukatpallyAdmin = await svc.adminMenu('b-121');
    expect(kukatpallyAdmin.flatMap((c) => c.items).map((i) => i.name)).toEqual(['Kukatpally Biryani']);
    expect(offersAt('b-121')).toEqual({ active: true, branchId: 'b-121' });
  });

  it('forces MANAGER createItem to their assigned branch and blocks shared/cross-branch edits', async () => {
    const { svc, prisma } = makeMenuService();
    const created = await svc.createItem({ ...baseInput, categoryId: 'c2', branchId: 'main' }, manager121);
    expect(created.branchId).toBe('b-121');
    expect(prisma.menuItem.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ branchId: 'b-121' }) }));

    await expect(svc.createItem({ ...baseInput, categoryId: 'c1' }, manager121)).rejects.toThrow(/belonging to this branch/);
    await expect(svc.updateItem('shared-1', baseInput, manager121)).rejects.toThrow(/shared menu items/);
    await expect(svc.deleteItem('shared-1', manager121)).rejects.toThrow(/shared menu items/);
    await expect(svc.updateItem('lfc-only', baseInput, manager121)).rejects.toThrow(/do not have access/);
    await expect(svc.deleteItem('lfc-only', manager121)).rejects.toThrow(/do not have access/);
  });

  it('scopes categories per branch for MANAGER and prevents cross-branch or shared category mutations', async () => {
    const { svc } = makeMenuService();
    const createdCat = await svc.createCategory({ branchId: 'main', name: 'Main Starters', sortOrder: 0, active: true }, manager121);
    expect(createdCat.branchId).toBe('b-121');

    const b121Cats = await svc.listCategories('b-121');
    expect(b121Cats.map((c) => c.name)).toEqual(['Biryani']);

    await expect(svc.updateCategory('c1', { name: 'Hacked', sortOrder: 0, active: true }, manager121)).rejects.toThrow(/do not have access/);
    await expect(svc.deleteCategory('c1', manager121)).rejects.toThrow(/do not have access/);
    await expect(svc.updateCategory('c-shared', { name: 'Hacked', sortOrder: 0, active: true }, manager121)).rejects.toThrow(/shared categories/);
    await expect(svc.deleteCategory('c-shared', manager121)).rejects.toThrow(/shared categories/);
  });

  it('blocks MANAGER from changing price, availability, or offers on another branch exclusive item or global offers', async () => {
    const { svc } = makeMenuService();
    await expect(svc.setBranchPrice('lfc-only', 'b-121', 9000, manager121.id)).rejects.toThrow(/another branch/);
    await expect(svc.setAvailability('lfc-only', false, 'b-121')).rejects.toThrow(/another branch/);
    await expect(
      svc.createOffer({ branchId: null, name: 'Global', type: 'PERCENT', value: 10, itemId: null, categoryId: null, startsAt: null, endsAt: null, active: true }, manager121),
    ).rejects.toThrow(/assigned branches/);
    await expect(
      svc.createOffer({ branchId: 'b-121', name: 'Cross', type: 'PERCENT', value: 10, itemId: 'lfc-only', categoryId: null, startsAt: null, endsAt: null, active: true }, manager121),
    ).rejects.toThrow(/another branch/);
    await expect(svc.deleteOffer('global-offer', manager121)).rejects.toThrow(/all-branch offers/);
  });

  it('scopes EmployeesService.list strictly by branch for MANAGER and supports branch filter for OWNER', async () => {
    const allRows = [
      { id: 'o1', name: 'Owner', phone: '', designation: '', role: 'OWNER', branchId: null, active: true, username: 'owner', email: null, passwordHash: 'x', joinDate: '2026-01-01', exitDate: null, salaryType: 'MONTHLY', monthlySalaryPaise: 0, dailyRatePaise: 0, branches: [] },
      { id: 'c1', name: 'LFC Cashier', phone: '', designation: '', role: 'CASHIER', branchId: 'main', active: true, username: 'cashier', email: null, passwordHash: 'x', joinDate: '2026-01-01', exitDate: null, salaryType: 'MONTHLY', monthlySalaryPaise: 0, dailyRatePaise: 0, branches: [{ branchId: 'main' }] },
      { id: 'm1', name: 'Kukatpally Manager', phone: '', designation: '', role: 'MANAGER', branchId: 'b-121', active: true, username: 'mgr121', email: null, passwordHash: 'x', joinDate: '2026-01-01', exitDate: null, salaryType: 'MONTHLY', monthlySalaryPaise: 0, dailyRatePaise: 0, branches: [{ branchId: 'b-121' }] },
    ];
    const prisma: any = {
      employee: {
        findMany: vi.fn(async ({ where }: any) => {
          if (!where.OR) return allRows;
          const ids = where.OR[0].branchId.in as string[];
          return allRows.filter((e) => e.role !== 'OWNER' && ids.includes(e.branchId!));
        }),
      },
    };
    const empSvc = new EmployeesService(prisma, { log: vi.fn() } as any);

    const mgrList = await empSvc.list(false, manager121);
    expect(mgrList.map((e) => e.name)).toEqual(['Kukatpally Manager']);
    await expect(empSvc.list(false, manager121, 'main')).rejects.toThrow(/do not have access/);

    const ownerAll = await empSvc.list(false, owner);
    expect(ownerAll.map((e) => e.name)).toEqual(['Owner', 'LFC Cashier', 'Kukatpally Manager']);

    const owner121 = await empSvc.list(false, owner, 'b-121');
    expect(owner121.map((e) => e.name)).toEqual(['Kukatpally Manager']);
  });
});
