import { describe, expect, it, vi } from 'vitest';
import { CustomersController } from './customers';
import { paymentChannelForProvider } from '../orders/orders.service';

const OWNER = { id: 'staff_1', role: 'OWNER' as const, branchId: null, branchIds: [], username: 'owner' };

describe('paymentChannelForProvider', () => {
  it('distinguishes counter (including Counter UPI) from online gateway and demo/mock providers', () => {
    expect(paymentChannelForProvider('counter')).toBe('COUNTER');
    expect(paymentChannelForProvider('razorpay')).toBe('ONLINE');
    expect(paymentChannelForProvider('cashfree')).toBe('ONLINE');
    expect(paymentChannelForProvider('demo')).toBeNull();
    expect(paymentChannelForProvider('demo_counter')).toBeNull();
    expect(paymentChannelForProvider('mock')).toBeNull();
    expect(paymentChannelForProvider(null)).toBeNull();
  });
});

describe('CustomersController', () => {
  it('computes Online Paid, Counter Paid (including Counter UPI), and Total Spent from payment records while excluding demo/unpaid/refunded', async () => {
    const now = new Date('2026-12-04T10:00:00.000Z');
    const customerRow = {
      id: 'cust_1',
      phone: '+919876543210',
      name: 'Asha',
      gstin: null,
      createdAt: now,
      lastSeenAt: now,
      marketingOptIn: true,
      marketingOptOutAt: null,
    };

    const findManyPayments = vi.fn(async () => [
      // Online gateway payment
      { orderId: 'ord_online', provider: 'razorpay', amountPaise: 25000, order: { customerId: 'cust_1' } },
      // Counter UPI payment — must count under Counter Paid, NOT Online Paid
      { orderId: 'ord_counter_upi', provider: 'counter', amountPaise: 14700, order: { customerId: 'cust_1' } },
      // Counter Cash payment
      { orderId: 'ord_counter_cash', provider: 'counter', amountPaise: 10000, order: { customerId: 'cust_1' } },
      // Defensive check: even if a demo/mock row slipped into mock data, it is ignored
      { orderId: 'ord_demo', provider: 'demo', amountPaise: 99900, order: { customerId: 'cust_1' } },
    ]);

    const prisma: any = {
      customer: {
        count: vi.fn(async () => 1),
        findMany: vi.fn(async () => [customerRow]),
      },
      payment: {
        findMany: findManyPayments,
      },
    };
    const audit: any = { log: vi.fn(async () => {}) };
    const ctrl = new CustomersController(prisma, audit);

    const res = await ctrl.list({ page: 1, pageSize: 25, q: 'Asha' }, OWNER);

    expect(res.total).toBe(1);
    expect(res.items[0]).toMatchObject({
      id: 'cust_1',
      orderCount: 3,
      onlinePaidPaise: 25000,
      counterPaidPaise: 24700,
      totalSpentPaise: 49700,
    });

    // Verify backend query excludes unpaid, cancelled/failed, refunded, and demo/mock transactions
    const paymentWhere = (findManyPayments.mock.calls[0] as any[])[0].where;
    expect(paymentWhere.provider).toEqual({ notIn: ['demo', 'demo_counter', 'mock'] });
    expect(paymentWhere.order.paymentStatus).toBe('PAID');
    expect(paymentWhere.order.status).toEqual({ not: 'CANCELLED' });
    expect(paymentWhere.order.customer).toEqual({ phone: { not: { startsWith: 'demo:' } } });
  });

  it('returns paymentChannel and paymentMethod in customer order history and exports CSV columns', async () => {
    const now = new Date('2026-12-04T10:00:00.000Z');
    const customerRow = {
      id: 'cust_1',
      phone: '+919876543210',
      name: 'Asha',
      gstin: null,
      email: null,
      createdAt: now,
      lastSeenAt: now,
      marketingOptIn: false,
      marketingOptOutAt: null,
    };
    const makeOrder = (overrides: Partial<any>) => ({
      id: 'ord_1',
      branchId: 'br_1',
      branch: { id: 'br_1', code: 'LFC', name: 'Main branch' },
      couponCode: null,
      couponDiscountPaise: 0,
      orderNo: 101,
      type: 'DINE_IN',
      status: 'COMPLETED',
      billType: 'GST',
      table: null,
      customerName: 'Asha',
      customer: { phone: '+919876543210', email: null, name: 'Asha' },
      customerGstin: null,
      note: null,
      subtotalPaise: 14000,
      discountPaise: 0,
      taxablePaise: 14000,
      gstRateBp: 500,
      cgstPaise: 350,
      sgstPaise: 350,
      totalPaise: 14700,
      paymentStatus: 'PAID',
      printedAt: null,
      invoice: { number: 'LFC/2627/000001' },
      billToken: 'bt_1',
      cancelReason: null,
      createdAt: now,
      paidAt: now,
      refundedAt: null,
      readyAt: null,
      completedAt: now,
      items: [],
      payments: [],
      ...overrides,
    });

    const prisma: any = {
      customer: {
        findUnique: vi.fn(async () => customerRow),
        findMany: vi.fn(async () => [customerRow]),
      },
      order: {
        findMany: vi.fn(async () => [
          makeOrder({ id: 'ord_1', orderNo: 101, payments: [{ provider: 'counter', method: 'UPI', amountPaise: 14700 }] }),
          makeOrder({ id: 'ord_2', orderNo: 102, payments: [{ provider: 'razorpay', method: 'ONLINE', amountPaise: 20000 }], totalPaise: 20000 }),
          makeOrder({ id: 'ord_3', orderNo: 103, status: 'PLACED', paymentStatus: 'UNPAID', invoice: null, paidAt: null, completedAt: null, payments: [] }),
        ]),
      },
      payment: {
        findMany: vi.fn(async () => [
          { orderId: 'ord_1', provider: 'counter', amountPaise: 14700, order: { customerId: 'cust_1' } },
          { orderId: 'ord_2', provider: 'razorpay', amountPaise: 20000, order: { customerId: 'cust_1' } },
        ]),
      },
    };
    const audit: any = { log: vi.fn(async () => {}) };
    const ctrl = new CustomersController(prisma, audit);

    const detail = await ctrl.detail('cust_1', OWNER);
    expect(detail.orders[0].paymentChannel).toBe('COUNTER');
    expect(detail.orders[0].paymentMethod).toBe('UPI');
    expect(detail.orders[1].paymentChannel).toBe('ONLINE');
    expect(detail.orders[1].paymentMethod).toBe('ONLINE');
    expect(detail.orders[2].paymentChannel).toBeNull();
    expect(detail.orders[2].paymentMethod).toBeNull();

    const csv = await ctrl.exportCsv(OWNER);
    expect(csv).toContain('Online paid (INR),Counter paid (INR),Total spent (INR)');
    expect(csv).toContain('200.00,147.00,347.00');
  });
});
