import { describe, expect, it, vi } from 'vitest';
import { hasPermission } from '../../shared';
import type { StaffPrincipal } from '../../common/auth';
import { BranchesController } from './branches';

function makeController() {
  const allBranches = [
    { id: 'br_1', code: 'LFC', name: 'Lakhan Food Corner', active: true, isMain: true },
    { id: 'br_2', code: '121', name: 'Kukatpally', active: true, isMain: false },
  ];
  const svc: any = {
    list: vi.fn(async () => allBranches),
    listForIds: vi.fn(async (ids: string[]) => allBranches.filter((b) => ids.includes(b.id))),
    main: vi.fn(async () => allBranches[0]),
  };
  return { ctrl: new BranchesController(svc), svc };
}

const owner: StaffPrincipal = {
  id: 'own_1',
  name: 'Owner',
  role: 'OWNER',
  username: 'owner',
  branch: null,
  branches: [],
};

const managerBr1: StaffPrincipal = {
  id: 'mgr_1',
  name: 'Manager LFC',
  role: 'MANAGER',
  username: 'mgr_lfc',
  branch: { id: 'br_1', code: 'LFC', name: 'Lakhan Food Corner' },
  branches: [{ id: 'br_1', code: 'LFC', name: 'Lakhan Food Corner' }],
};

describe('Banner QR permissions and branch isolation', () => {
  it('allows OWNER and MANAGER to view Banner QR while keeping tables.manage OWNER-only', () => {
    expect(hasPermission('OWNER', 'qr.view')).toBe(true);
    expect(hasPermission('MANAGER', 'qr.view')).toBe(true);
    expect(hasPermission('CASHIER', 'qr.view')).toBe(false);
    expect(hasPermission('MANAGER', 'tables.manage')).toBe(false);
  });

  it('locks MANAGER to their assigned branch and blocks access to other branches', async () => {
    const { ctrl } = makeController();

    const ownQr = await ctrl.bannerQr(managerBr1);
    expect(ownQr).toMatchObject({ branchId: 'br_1', branchCode: 'LFC', menuPath: '/menu?branch=LFC' });

    await expect(ctrl.bannerQr(managerBr1, 'br_2')).rejects.toMatchObject({
      status: 403,
    });

    const ownerBr2 = await ctrl.bannerQr(owner, 'br_2');
    expect(ownerBr2).toMatchObject({ branchId: 'br_2', branchCode: '121', menuPath: '/menu?branch=121' });
  });
});
