import { describe, expect, it, vi } from 'vitest';
import type { StaffPrincipal } from '../../common/auth';
import { CustomersController } from './customers';

const MAIN = { id: 'br_main', code: 'LFC', name: 'Main branch', isMain: true, active: true };
const KKP = { id: 'br_kkp', code: 'KKP', name: 'Kukatpally', isMain: false, active: true };

const OWNER: StaffPrincipal = { id: 'u1', name: 'Owner', role: 'OWNER', username: 'owner', branch: null, branches: [] };
const MANAGER_MAIN: StaffPrincipal = { id: 'u2', name: 'Manager', role: 'MANAGER', username: 'mgr', branch: MAIN, branches: [MAIN] };

describe('CustomersController.dashboard (Sales Reports, Hourly & EOD)', () => {
  it('computes branch-wise metrics, separates Counter UPI from Online, buckets IST dates/hours, and enforces branch isolation', async () => {
    const orders = [
      // 2026-12-04 18:45 UTC = 2026-12-05 00:15 IST (Main branch, Counter Cash)
      {
        id: 'o1',
        branchId: 'br_main',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotalPaise: 20000,
        discountPaise: 2000,
        taxablePaise: 18000,
        cgstPaise: 450,
        sgstPaise: 450,
        totalPaise: 18900,
        createdAt: new Date('2026-12-04T18:40:00.000Z'),
        paidAt: new Date('2026-12-04T18:45:00.000Z'),
        refundedAt: null,
        payments: [{ provider: 'counter', method: 'CASH', amountPaise: 18900 }],
      },
      // 2026-12-05 14:30 IST = 09:00 UTC (Main branch, Razorpay Online)
      {
        id: 'o2',
        branchId: 'br_main',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotalPaise: 10000,
        discountPaise: 0,
        taxablePaise: 10000,
        cgstPaise: 250,
        sgstPaise: 250,
        totalPaise: 10500,
        createdAt: new Date('2026-12-05T08:55:00.000Z'),
        paidAt: new Date('2026-12-05T09:00:00.000Z'),
        refundedAt: null,
        payments: [{ provider: 'razorpay', method: 'ONLINE', amountPaise: 10500 }],
      },
      // 2026-12-05 14:45 IST (Kukatpally, Counter UPI — must NOT count as Online)
      {
        id: 'o3',
        branchId: 'br_kkp',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotalPaise: 15000,
        discountPaise: 0,
        taxablePaise: 15000,
        cgstPaise: 0,
        sgstPaise: 0,
        totalPaise: 15000,
        createdAt: new Date('2026-12-05T09:10:00.000Z'),
        paidAt: new Date('2026-12-05T09:15:00.000Z'),
        refundedAt: null,
        payments: [{ provider: 'counter', method: 'UPI', amountPaise: 15000 }],
      },
      // Refunded order (excluded from sales, counted under refunded)
      {
        id: 'o4',
        branchId: 'br_main',
        status: 'CANCELLED',
        paymentStatus: 'REFUNDED',
        subtotalPaise: 5000,
        discountPaise: 0,
        taxablePaise: 5000,
        cgstPaise: 0,
        sgstPaise: 0,
        totalPaise: 5000,
        createdAt: new Date('2026-12-05T09:20:00.000Z'),
        paidAt: new Date('2026-12-05T09:22:00.000Z'),
        refundedAt: new Date('2026-12-05T09:25:00.000Z'),
        payments: [{ provider: 'counter', method: 'CASH', amountPaise: 5000 }],
      },
      // Unpaid order
      {
        id: 'o5',
        branchId: 'br_kkp',
        status: 'PLACED',
        paymentStatus: 'UNPAID',
        subtotalPaise: 8000,
        discountPaise: 0,
        taxablePaise: 8000,
        cgstPaise: 0,
        sgstPaise: 0,
        totalPaise: 8000,
        createdAt: new Date('2026-12-05T09:30:00.000Z'),
        paidAt: null,
        refundedAt: null,
        payments: [],
      },
    ];

    const prisma: any = {
      branch: {
        findMany: vi.fn(async ({ where }: any) => {
          const all = [MAIN, KKP];
          return where?.id?.in ? all.filter((b) => where.id.in.includes(b.id)) : all;
        }),
      },
      order: {
        findMany: vi.fn(async () => orders),
      },
    };
    const ctrl = new CustomersController(prisma, { log: vi.fn() } as any);

    const res = await ctrl.dashboard({ from: '2026-12-04', to: '2026-12-05' }, OWNER);

    expect(res.summary).toMatchObject({
      orders: 3,
      grossPaise: 45000,
      discountPaise: 2000,
      netPaise: 43000,
      gstPaise: 1400,
      totalPaise: 44400,
      counterCashPaise: 18900,
      counterUpiPaise: 15000,
      onlinePaise: 10500,
      refundedOrders: 1,
      refundedPaise: 5000,
      unpaidOrders: 1,
      unpaidPaise: 8000,
    });

    // Branch breakdown
    expect(res.branches).toHaveLength(2);
    expect(res.branches[0]).toMatchObject({ branchId: 'br_main', orders: 2, totalPaise: 29400, counterCashPaise: 18900, onlinePaise: 10500 });
    expect(res.branches[1]).toMatchObject({ branchId: 'br_kkp', orders: 1, totalPaise: 15000, counterUpiPaise: 15000, onlinePaise: 0, unpaidPaise: 8000 });

    // IST EOD: 2026-12-04T18:45Z is 2026-12-05 00:15 IST -> all 3 paid orders belong to 2026-12-05!
    const dec5 = res.eod.find((r) => r.date === '2026-12-05');
    const dec4 = res.eod.find((r) => r.date === '2026-12-04');
    expect(dec5?.orders).toBe(3);
    expect(dec5?.totalPaise).toBe(44400);
    expect(dec4?.orders).toBe(0);

    // Hourly IST filter: hour 14 IST has o2 (10500) + o3 (15000)
    const h14 = await ctrl.dashboard({ from: '2026-12-05', to: '2026-12-05', hour: 14 }, OWNER);
    expect(h14.summary.orders).toBe(2);
    expect(h14.summary.totalPaise).toBe(25500);

    // Manager branch isolation: requesting Kukatpally as Main branch manager throws 403
    await expect(ctrl.dashboard({ from: '2026-12-05', to: '2026-12-05', branchId: 'br_kkp' }, MANAGER_MAIN)).rejects.toMatchObject({ status: 403 });
  });
});
