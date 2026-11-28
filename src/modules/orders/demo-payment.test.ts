import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    NODE_ENV: 'production',
    OWNER_ALERT_EMAIL: '',
    PAYMENT_PROVIDER: 'counter',
  },
  isAuthorizedDemoKey: (k?: string) => k === 'demo-access-key-at-least-16-chars',
}));

import { OrdersService } from './orders.service';

function makeOrdersService(orderOverrides: Partial<any> = {}) {
  const baseOrder = {
    id: 'ord_1',
    branchId: 'br_1',
    customerId: 'cust_demo_1',
    orderNo: 101,
    type: 'DINE_IN',
    status: 'PLACED',
    billType: 'NON_GST',
    couponCode: null,
    couponDiscountPaise: 0,
    customerName: 'Demo User',
    customerGstin: null,
    note: null,
    subtotalPaise: 20000,
    discountPaise: 0,
    taxablePaise: 20000,
    gstRateBp: 0,
    cgstPaise: 0,
    sgstPaise: 0,
    totalPaise: 20000,
    paymentStatus: 'UNPAID',
    printedAt: null,
    billToken: 'bt_1',
    cancelReason: null,
    createdAt: new Date(),
    paidAt: null,
    refundedAt: null,
    readyAt: null,
    completedAt: null,
    branch: { id: 'br_1', code: 'LFC', name: 'Lakhan Food Corner' },
    table: null,
    customer: { phone: 'demo:9123456789' },
    payments: [],
    invoice: null,
    items: [],
    ...orderOverrides,
  };

  const invoiceCreate = vi.fn();
  const invoiceCounterUpsert = vi.fn();
  const paymentCreate = vi.fn(async ({ data }: any) => {
    baseOrder.payments = [data];
    return data;
  });
  const notify: any = {
    sendBill: vi.fn(),
    sendPaidOrderEmail: vi.fn(),
    sendOwnerPaymentAlert: vi.fn(),
  };

  const tx: any = {
    $queryRaw: vi.fn(async () => [{ id: baseOrder.id }]),
    order: {
      findUnique: vi.fn(async () => baseOrder),
      update: vi.fn(async ({ data }: any) => Object.assign(baseOrder, data)),
    },
    payment: {
      findFirst: vi.fn(async () => (baseOrder.payments.length ? baseOrder.payments[0] : null)),
      create: paymentCreate,
    },
    orderEvent: { create: vi.fn(async () => ({})) },
    invoice: { create: invoiceCreate },
    invoiceCounter: { upsert: invoiceCounterUpsert },
  };

  const prisma: any = {
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };

  const svc = new OrdersService(prisma, {} as any, {} as any, {} as any, notify);
  return { svc, baseOrder, invoiceCreate, invoiceCounterUpsert, paymentCreate, notify };
}

describe('OrdersService.confirmDemoPayment', () => {
  it('PREPAID: marks demo order PAID without creating invoices or sending notifications, and blocks duplicate payment', async () => {
    const { svc, invoiceCreate, invoiceCounterUpsert, notify } = makeOrdersService();
    const paid = await svc.confirmDemoPayment('ord_1', { customerId: 'cust_demo_1', amountPaise: 20000 });
    expect(paid.paymentStatus).toBe('PAID');
    expect(paid.paymentMethod).toBe('ONLINE');
    expect(paid.invoiceNumber).toBeNull();
    expect(invoiceCreate).not.toHaveBeenCalled();
    expect(invoiceCounterUpsert).not.toHaveBeenCalled();
    expect(notify.sendBill).not.toHaveBeenCalled();
    expect(notify.sendOwnerPaymentAlert).not.toHaveBeenCalled();

    await expect(svc.confirmDemoPayment('ord_1', { customerId: 'cust_demo_1', amountPaise: 20000 })).rejects.toMatchObject({
      status: 409,
      response: { code: 'ORDER_ALREADY_PAID' },
    });
  });

  it('POSTPAID: marks unpaid demo order PAID via counter Cash/UPI/Card without invoices and blocks duplicate', async () => {
    const { svc, invoiceCreate, invoiceCounterUpsert, notify } = makeOrdersService();
    const paid = await svc.confirmDemoPayment('ord_1', { amountPaise: 20000, method: 'CASH', recordedBy: 'staff_1' });
    expect(paid.paymentStatus).toBe('PAID');
    expect(paid.paymentMethod).toBe('CASH');
    expect(paid.invoiceNumber).toBeNull();
    expect(invoiceCreate).not.toHaveBeenCalled();
    expect(invoiceCounterUpsert).not.toHaveBeenCalled();
    expect(notify.sendBill).not.toHaveBeenCalled();

    await expect(svc.confirmDemoPayment('ord_1', { amountPaise: 20000, method: 'UPI', recordedBy: 'staff_1' })).rejects.toMatchObject({
      status: 409,
      response: { code: 'ORDER_ALREADY_PAID' },
    });
  });

  it('rejects real customer orders, wrong owners, and amount mismatches', async () => {
    const real = makeOrdersService({ customer: { phone: '9123456789' }, customerId: 'cust_real_1' });
    await expect(real.svc.confirmDemoPayment('ord_1', { customerId: 'cust_real_1', amountPaise: 20000 })).rejects.toMatchObject({
      status: 403,
      response: { code: 'FORBIDDEN' },
    });

    const wrongOwner = makeOrdersService();
    await expect(wrongOwner.svc.confirmDemoPayment('ord_1', { customerId: 'other_cust', amountPaise: 20000 })).rejects.toMatchObject({
      status: 404,
    });

    const badAmount = makeOrdersService();
    await expect(badAmount.svc.confirmDemoPayment('ord_1', { customerId: 'cust_demo_1', amountPaise: 100 })).rejects.toMatchObject({
      status: 400,
      response: { code: 'AMOUNT_MISMATCH' },
    });
  });
});
