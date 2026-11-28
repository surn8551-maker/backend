import { describe, expect, it, vi } from 'vitest';
import { MenuService } from './menu';
import type { StaffPrincipal } from '../../common/auth';

const branch1 = { id: 'b1', code: 'BR1', name: 'Branch 1', isMain: false };
const branch2 = { id: 'b2', code: 'BR2', name: 'Branch 2', isMain: false };

const manager1: StaffPrincipal = {
  id: 'm1',
  name: 'Manager 1',
  role: 'MANAGER',
  username: 'mgr1',
  branch: branch1,
  branches: [branch1],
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
    ['b2-only', { id: 'b2-only', categoryId: 'c1', branchId: 'b2', name: 'B2 Special', description: '', pricePaise: 15000, isVeg: true, available: true, imageUrl: null, sortOrder: 1, deletedAt: null }],
  ]);

  const prisma: any = {
    category: { findFirst: vi.fn(async ({ where }: any) => (where.id === 'c1' ? { id: 'c1', name: 'Dosa', active: true, deletedAt: null } : null)) },
    menuItem: {
      findFirst: vi.fn(async ({ where }: any) => items.get(where.id) ?? null),
      create: vi.fn(async ({ data }: any) => ({ id: 'new-item', ...data })),
      update: vi.fn(async ({ where, data }: any) => ({ ...items.get(where.id), ...data })),
    },
    offer: {
      findUnique: vi.fn(async ({ where }: any) =>
        where.id === 'global-offer'
          ? { id: 'global-offer', branchId: null, name: 'Global', type: 'PERCENT', value: 10, itemId: null, categoryId: null, startsAt: null, endsAt: null, active: true, createdAt: new Date() }
          : null,
      ),
      create: vi.fn(async ({ data }: any) => ({ id: 'new-offer', ...data, createdAt: new Date() })),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  };
  const branches: any = { get: vi.fn(async (id: string) => (id === 'b1' ? branch1 : branch2)), main: vi.fn(async () => ({ id: 'main', code: 'LFC', isMain: true })) };
  const audit: any = { log: vi.fn(async () => undefined) };
  const uploads: any = { removeIfOwned: vi.fn(async () => undefined) };
  return { svc: new MenuService(prisma, audit, branches, uploads), prisma };
}

describe('MenuService branch-isolation security', () => {
  const baseInput = { categoryId: 'c1', name: 'Test', description: '', pricePaise: 12000, isVeg: true, available: true, imageUrl: '', sortOrder: 0 };

  it('forces MANAGER createItem to their assigned branch and blocks shared/cross-branch edits', async () => {
    const { svc, prisma } = makeMenuService();
    const created = await svc.createItem({ ...baseInput, branchId: 'b2' }, manager1);
    expect(created.branchId).toBe('b1');
    expect(prisma.menuItem.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ branchId: 'b1' }) }));

    await expect(svc.updateItem('shared-1', baseInput, manager1)).rejects.toThrow(/shared menu items/);
    await expect(svc.deleteItem('shared-1', manager1)).rejects.toThrow(/shared menu items/);
    await expect(svc.updateItem('b2-only', baseInput, manager1)).rejects.toThrow(/do not have access/);
    await expect(svc.deleteItem('b2-only', manager1)).rejects.toThrow(/do not have access/);
  });

  it('blocks MANAGER from changing price, availability, or offers on another branch exclusive item or global offers', async () => {
    const { svc } = makeMenuService();
    await expect(svc.setBranchPrice('b2-only', 'b1', 9000, manager1.id)).rejects.toThrow(/another branch/);
    await expect(svc.setAvailability('b2-only', false, 'b1')).rejects.toThrow(/another branch/);
    await expect(
      svc.createOffer({ branchId: null, name: 'Global', type: 'PERCENT', value: 10, itemId: null, categoryId: null, startsAt: null, endsAt: null, active: true }, manager1),
    ).rejects.toThrow(/assigned branches/);
    await expect(
      svc.createOffer({ branchId: 'b1', name: 'Cross', type: 'PERCENT', value: 10, itemId: 'b2-only', categoryId: null, startsAt: null, endsAt: null, active: true }, manager1),
    ).rejects.toThrow(/another branch/);
    await expect(svc.deleteOffer('global-offer', manager1)).rejects.toThrow(/all-branch offers/);
  });

  it('allows OWNER to edit shared items and create all-branch offers', async () => {
    const { svc } = makeMenuService();
    const updated = await svc.updateItem('shared-1', baseInput, owner);
    expect(updated.branchId).toBeNull();
    const offer = await svc.createOffer({ branchId: null, name: 'Global', type: 'PERCENT', value: 10, itemId: null, categoryId: null, startsAt: null, endsAt: null, active: true }, owner);
    expect(offer.branchId).toBeNull();
  });
});
