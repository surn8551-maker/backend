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

  it('dispatches WhatsApp receipt once on confirmed real payment and prevents duplicates', async () => {
    const baseOrder: any = {
      id: 'ord_real_1',
      branchId: 'br_1',
      customerId: 'cust_real_1',
      orderNo: 205,
      type: 'TAKEAWAY',
      status: 'PLACED',
      billType: 'NON_GST',
      couponCode: null,
      couponDiscountPaise: 0,
      customerName: 'Priya',
      customerGstin: null,
      note: null,
      subtotalPaise: 25200,
      discountPaise: 0,
      taxablePaise: 25200,
      gstRateBp: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      totalPaise: 25200,
      paymentStatus: 'UNPAID',
      printedAt: null,
      receiptSentAt: null,
      billToken: 'bt_real_1',
      cancelReason: null,
      createdAt: new Date(),
      paidAt: null,
      refundedAt: null,
      readyAt: null,
      completedAt: null,
      branch: { id: 'br_1', code: 'LFC', name: 'Lakhan Food Corner' },
      table: null,
      customer: { phone: '9876543210', name: 'Priya', email: null },
      payments: [],
      invoice: null,
      items: [],
    };
    const notify: any = {
      sendBill: vi.fn(async () => true),
      sendPaidOrderEmail: vi.fn(),
      sendOwnerPaymentAlert: vi.fn(),
    };
    const tx: any = {
      $queryRaw: vi.fn(async () => [{ id: baseOrder.id }]),
      order: {
        findUnique: vi.fn(async () => baseOrder),
        update: vi.fn(async ({ data }: any) => Object.assign(baseOrder, data)),
      },
      payment: { create: vi.fn(async ({ data }: any) => (baseOrder.payments = [data])) },
      invoice: {
        findUnique: vi.fn(async () => null),
        create: vi.fn(async ({ data }: any) => (baseOrder.invoice = data)),
      },
      invoiceCounter: { upsert: vi.fn(async () => ({ next: 2 })) },
      orderEvent: { create: vi.fn(async () => ({})) },
    };
    const prisma: any = {
      $transaction: vi.fn(async (fn: any) => fn(tx)),
      payment: { findUnique: vi.fn(async () => null) },
      order: {
        updateMany: vi.fn(async ({ where, data }: any) => {
          if (where.receiptSentAt === null && baseOrder.receiptSentAt !== null) return { count: 0 };
          Object.assign(baseOrder, data);
          return { count: 1 };
        }),
      },
    };
    const svc = new OrdersService(prisma, {} as any, notify, {} as any, {} as any);

    const paid = await svc.confirmPayment('ord_real_1', {
      amountPaise: 25200,
      method: 'UPI',
      provider: 'counter',
      providerRef: 'upi_1',
      recordedBy: 'staff_1',
    });
    expect(paid.paymentStatus).toBe('PAID');
    await Promise.resolve();
    await Promise.resolve();
    expect(notify.sendBill).toHaveBeenCalledTimes(1);
    expect(notify.sendBill).toHaveBeenCalledWith('9876543210', {
      orderId: 'ord_real_1',
      customerName: 'Priya',
      orderNo: 205,
      totalPaise: 25200,
      billToken: 'bt_real_1',
      invoiceNumber: paid.invoiceNumber,
    });

    // Second attempt on same order is blocked by ORDER_ALREADY_PAID and does not re-send receipt.
    await expect(
      svc.confirmPayment('ord_real_1', {
        amountPaise: 25200,
        method: 'UPI',
        provider: 'counter',
        providerRef: 'upi_2',
        recordedBy: 'staff_1',
      }),
    ).rejects.toMatchObject({ status: 409, response: { code: 'ORDER_ALREADY_PAID' } });
    expect(notify.sendBill).toHaveBeenCalledTimes(1);
  });
});
