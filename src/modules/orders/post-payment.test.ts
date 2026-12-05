import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    NODE_ENV: 'production',
    OWNER_ALERT_EMAIL: '',
    PAYMENT_PROVIDER: 'razorpay',
  },
}));

import { OrdersService } from './orders.service';

function makePostPaymentHarness(overrides: Partial<any> = {}) {
  const orderRow: any = {
    id: 'ord_1',
    branchId: 'br_1',
    customerId: 'cust_1',
    orderNo: 55,
    type: 'DINE_IN',
    status: 'COMPLETED',
    billType: 'GST',
    couponCode: null,
    couponDiscountPaise: 0,
    customerName: 'Asha',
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
    receiptSentAt: null,
    billToken: 'bt_55',
    cancelReason: null,
    createdAt: new Date(),
    paidAt: new Date(),
    refundedAt: null,
    readyAt: null,
    completedAt: new Date(),
    branch: { id: 'br_1', code: 'LFC', name: 'Main branch' },
    table: null,
    customer: { phone: '9876543210', email: null, name: 'Asha' },
    payments: [{ provider: 'razorpay', method: 'ONLINE', amountPaise: 14700 }],
    invoice: { number: 'LFC/2627/000055' },
    items: [],
    ...overrides,
  };

  const notify: any = {
    sendBill: vi.fn(async () => true),
    sendPaidOrderEmail: vi.fn(),
    sendOwnerPaymentAlert: vi.fn(),
  };

  const prisma: any = {
    order: {
      findFirst: vi.fn(async () => orderRow),
      findUnique: vi.fn(async () => orderRow),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.printedAt === null) {
          if (orderRow.printedAt !== null || orderRow.paymentStatus !== 'PAID' || orderRow.customer.phone.startsWith('demo:')) {
            return { count: 0 };
          }
          orderRow.printedAt = data.printedAt;
          return { count: 1 };
        }
        if (where.receiptSentAt === null) {
          if (orderRow.receiptSentAt !== null || orderRow.paymentStatus !== 'PAID') {
            return { count: 0 };
          }
          orderRow.receiptSentAt = data.receiptSentAt;
          return { count: 1 };
        }
        if ('receiptSentAt' in data) {
          orderRow.receiptSentAt = data.receiptSentAt;
          return { count: 1 };
        }
        return { count: 0 };
      }),
    },
  };

  const svc = new OrdersService(prisma, {} as any, notify, {} as any, {} as any);
  return { svc, orderRow, notify };
}

describe('Post-payment KOT claim & WhatsApp receipt idempotency', () => {
  it('claims KOT print once for a PAID order and blocks duplicate print claims', async () => {
    const { svc } = makePostPaymentHarness();
    await expect(svc.claimPrint('ord_1')).resolves.toEqual({ claimed: true });
    await expect(svc.claimPrint('ord_1')).resolves.toEqual({ claimed: false });

    const unpaid = makePostPaymentHarness({ paymentStatus: 'UNPAID', paidAt: null });
    await expect(unpaid.svc.claimPrint('ord_1')).resolves.toEqual({ claimed: false });
  });

  it('retries failed WhatsApp receipt safely and prevents duplicate sends once sent', async () => {
    const { svc, orderRow, notify } = makePostPaymentHarness();
    notify.sendBill.mockResolvedValueOnce(false);

    // First attempt fails -> receiptSentAt resets to null so retry is allowed
    const first = await svc.retryWhatsAppReceipt('ord_1');
    expect(first.receiptSentAt).toBeNull();
    expect(notify.sendBill).toHaveBeenCalledTimes(1);

    // Retry succeeds -> receiptSentAt is set
    notify.sendBill.mockResolvedValueOnce(true);
    const second = await svc.retryWhatsAppReceipt('ord_1');
    expect(second.receiptSentAt).not.toBeNull();
    expect(notify.sendBill).toHaveBeenCalledTimes(2);

    // Subsequent retry does NOT duplicate WhatsApp send
    const third = await svc.retryWhatsAppReceipt('ord_1');
    expect(third.receiptSentAt).toBe(second.receiptSentAt);
    expect(notify.sendBill).toHaveBeenCalledTimes(2);
    expect(orderRow.receiptSentAt).not.toBeNull();
  });

  it('never sends WhatsApp receipt on unpaid or demo orders', async () => {
    const unpaid = makePostPaymentHarness({ paymentStatus: 'UNPAID', invoice: null });
    await expect(unpaid.svc.retryWhatsAppReceipt('ord_1')).rejects.toMatchObject({ status: 409, response: { code: 'NOT_PAID' } });

    const demo = makePostPaymentHarness({ customer: { phone: 'demo:999', email: null, name: 'Demo' } });
    await expect(demo.svc.retryWhatsAppReceipt('ord_1')).rejects.toMatchObject({ status: 403, response: { code: 'DEMO_ORDER' } });
  });
});
