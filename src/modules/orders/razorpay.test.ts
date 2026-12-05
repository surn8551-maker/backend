import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    PAYMENT_PROVIDER: 'razorpay',
    RAZORPAY_KEY_ID: 'rzp_test_123456',
    RAZORPAY_KEY_SECRET: 'rzp_secret_abcdef',
    RAZORPAY_WEBHOOK_SECRET: 'whsec_123456',
  },
}));

import { appError } from '../../common/errors';
import { RazorpayService, verifyRazorpaySignature, verifyRazorpayWebhookSignature } from './razorpay.service';

function makeDeps(overrides: { order?: any; paymentRow?: any; confirmImpl?: any } = {}) {
  const orderDto: any = overrides.order ?? {
    id: 'ord_1',
    orderNo: 42,
    totalPaise: 14700,
    status: 'PLACED',
    paymentStatus: 'UNPAID',
    customerName: 'Asha',
    customerPhone: '9876543210',
    branch: { id: 'br_1', code: 'LFC', name: 'Main branch' },
  };
  const ordersSvc: any = {
    getForCustomer: vi.fn(async () => orderDto),
    confirmPayment: vi.fn(overrides.confirmImpl ?? (async () => ({ ...orderDto, paymentStatus: 'PAID', status: 'COMPLETED' }))),
  };
  const settingsSvc: any = {
    getRow: vi.fn(async () => ({ shopName: 'Lakhan Food Corner' })),
  };
  const prisma: any = {
    payment: { findFirst: vi.fn(async () => overrides.paymentRow ?? null) },
  };
  const audit: any = {
    log: vi.fn(async () => undefined),
  };
  const svc = new RazorpayService(ordersSvc, settingsSvc, prisma, audit);
  return { svc, ordersSvc, prisma, audit, orderDto };
}

describe('RazorpayService Audit & Security Tests', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies checkout and webhook HMAC-SHA256 signatures accurately', () => {
    const sig = createHmac('sha256', 'rzp_secret_abcdef').update('order_rzp_1|pay_rzp_1').digest('hex');
    expect(verifyRazorpaySignature('order_rzp_1', 'pay_rzp_1', sig, 'rzp_secret_abcdef')).toBe(true);
    expect(verifyRazorpaySignature('order_rzp_1', 'pay_rzp_1', 'bad_sig', 'rzp_secret_abcdef')).toBe(false);

    const raw = Buffer.from('{"event":"payment.captured"}', 'utf8');
    const whSig = createHmac('sha256', 'whsec_123456').update(raw).digest('hex');
    expect(verifyRazorpayWebhookSignature(raw, whSig, 'whsec_123456')).toBe(true);
    expect(verifyRazorpayWebhookSignature(raw, 'tampered', 'whsec_123456')).toBe(false);
  });

  it('creates a Razorpay order and confirms captured payment after server verification', async () => {
    const { svc, ordersSvc } = makeDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/v1/orders')) {
          return new Response(JSON.stringify({ id: 'order_rzp_1', amount: 14700, currency: 'INR', receipt: 'ord_1' }), { status: 200 });
        }
        if (url.endsWith('/v1/payments/pay_rzp_1')) {
          return new Response(JSON.stringify({ id: 'pay_rzp_1', order_id: 'order_rzp_1', amount: 14700, currency: 'INR', status: 'captured' }), { status: 200 });
        }
        if (url.endsWith('/v1/orders/order_rzp_1')) {
          return new Response(JSON.stringify({ id: 'order_rzp_1', amount: 14700, currency: 'INR', receipt: 'ord_1' }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }),
    );

    const created = await svc.createGatewayOrder('ord_1', 'cust_1');
    expect(created).toMatchObject({ keyId: 'rzp_test_123456', razorpayOrderId: 'order_rzp_1', amountPaise: 14700, currency: 'INR' });

    const sig = createHmac('sha256', 'rzp_secret_abcdef').update('order_rzp_1|pay_rzp_1').digest('hex');
    const paid = await svc.verifyAndConfirm('ord_1', 'cust_1', {
      razorpayOrderId: 'order_rzp_1',
      razorpayPaymentId: 'pay_rzp_1',
      razorpaySignature: sig,
    });
    expect(paid.paymentStatus).toBe('PAID');
    expect(ordersSvc.confirmPayment).toHaveBeenCalledWith('ord_1', {
      provider: 'razorpay',
      providerRef: 'pay_rzp_1',
      method: 'ONLINE',
      amountPaise: 14700,
      recordedBy: null,
    });
  });

  it('blocks demo, cancelled, and already-paid orders from creating gateway orders', async () => {
    const demo = makeDeps({ order: { id: 'o1', totalPaise: 1000, status: 'PLACED', paymentStatus: 'UNPAID', customerPhone: 'demo:999', branch: { code: 'LFC' } } });
    await expect(demo.svc.createGatewayOrder('o1', 'c1')).rejects.toMatchObject({ status: 403, response: { code: 'DEMO_ORDER' } });

    const cancelled = makeDeps({ order: { id: 'o2', totalPaise: 1000, status: 'CANCELLED', paymentStatus: 'UNPAID', customerPhone: '999', branch: { code: 'LFC' } } });
    await expect(cancelled.svc.createGatewayOrder('o2', 'c1')).rejects.toMatchObject({ status: 409, response: { code: 'ORDER_NOT_PAYABLE' } });

    const paid = makeDeps({ order: { id: 'o3', totalPaise: 1000, status: 'COMPLETED', paymentStatus: 'PAID', customerPhone: '999', branch: { code: 'LFC' } } });
    await expect(paid.svc.createGatewayOrder('o3', 'c1')).rejects.toMatchObject({ status: 409, response: { code: 'ORDER_ALREADY_PAID' } });
  });

  it('rejects invalid signature, order mismatch, and amount tampering', async () => {
    const { svc, ordersSvc } = makeDeps();

    await expect(
      svc.verifyAndConfirm('ord_1', 'cust_1', { razorpayOrderId: 'order_rzp_1', razorpayPaymentId: 'pay_rzp_1', razorpaySignature: 'wrong' }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_SIGNATURE' } });

    const sig = createHmac('sha256', 'rzp_secret_abcdef').update('order_rzp_1|pay_rzp_1').digest('hex');

    // Amount tampering: gateway payment has 100 paise instead of 14700 paise
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/v1/payments/pay_rzp_1')) {
          return new Response(JSON.stringify({ id: 'pay_rzp_1', order_id: 'order_rzp_1', amount: 100, currency: 'INR', status: 'captured' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'order_rzp_1', amount: 14700, currency: 'INR', receipt: 'ord_1' }), { status: 200 });
      }),
    );
    await expect(
      svc.verifyAndConfirm('ord_1', 'cust_1', { razorpayOrderId: 'order_rzp_1', razorpayPaymentId: 'pay_rzp_1', razorpaySignature: sig }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'AMOUNT_MISMATCH' } });

    // Order mismatch: receipt belongs to another order
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/v1/payments/pay_rzp_1')) {
          return new Response(JSON.stringify({ id: 'pay_rzp_1', order_id: 'order_rzp_1', amount: 14700, currency: 'INR', status: 'captured' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'order_rzp_1', amount: 14700, currency: 'INR', receipt: 'ord_OTHER' }), { status: 200 });
      }),
    );
    await expect(
      svc.verifyAndConfirm('ord_1', 'cust_1', { razorpayOrderId: 'order_rzp_1', razorpayPaymentId: 'pay_rzp_1', razorpaySignature: sig }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'PAYMENT_MISMATCH' } });
    expect(ordersSvc.confirmPayment).not.toHaveBeenCalled();
  });

  it('logs audit reconciliation alert when a duplicate gateway charge hits an already-paid order', async () => {
    const { svc, audit } = makeDeps({
      confirmImpl: async () => {
        throw appError(409, 'ORDER_ALREADY_PAID', 'This order is already paid');
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/v1/payments/pay_rzp_dup')) {
          return new Response(JSON.stringify({ id: 'pay_rzp_dup', order_id: 'order_rzp_2', amount: 14700, currency: 'INR', status: 'captured' }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'order_rzp_2', amount: 14700, currency: 'INR', receipt: 'ord_1' }), { status: 200 });
      }),
    );
    const sig = createHmac('sha256', 'rzp_secret_abcdef').update('order_rzp_2|pay_rzp_dup').digest('hex');
    await expect(
      svc.verifyAndConfirm('ord_1', 'cust_1', { razorpayOrderId: 'order_rzp_2', razorpayPaymentId: 'pay_rzp_dup', razorpaySignature: sig }),
    ).rejects.toMatchObject({ status: 409, response: { code: 'ORDER_ALREADY_PAID' } });
    expect(audit.log).toHaveBeenCalledWith(null, 'payment.duplicate_detected', 'Order', 'ord_1', expect.objectContaining({ providerRef: 'pay_rzp_dup' }));
  });

  it('validates webhook rawBody signature, rejects malformed JSON, and handles conflicts without retry loops', async () => {
    const { svc, ordersSvc, audit } = makeDeps();
    await expect(svc.handleWebhook(Buffer.from('{}'), 'bad')).rejects.toMatchObject({ status: 401, response: { code: 'INVALID_SIGNATURE' } });

    const badJson = Buffer.from('{bad', 'utf8');
    const badJsonSig = createHmac('sha256', 'whsec_123456').update(badJson).digest('hex');
    await expect(svc.handleWebhook(badJson, badJsonSig)).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_PAYLOAD' } });

    const payload = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_wh_1', order_id: 'rzp_o_1', amount: 14700, currency: 'INR', status: 'captured', notes: { orderId: 'ord_1' } } } },
      }),
      'utf8',
    );
    const sig = createHmac('sha256', 'whsec_123456').update(payload).digest('hex');
    await expect(svc.handleWebhook(payload, sig)).resolves.toEqual({ ok: true });
    expect(ordersSvc.confirmPayment).toHaveBeenCalledTimes(1);

    // Conflict in webhook (e.g. cancelled order) logs reconciliation alert and returns ok: true
    ordersSvc.confirmPayment.mockRejectedValueOnce(appError(409, 'ORDER_NOT_PAYABLE', 'Cancelled'));
    await expect(svc.handleWebhook(payload, sig)).resolves.toEqual({ ok: true });
    expect(audit.log).toHaveBeenCalledWith(null, 'payment.webhook_conflict', 'Order', 'ord_1', expect.objectContaining({ providerRef: 'pay_wh_1' }));
  });

  it('initiates gateway refund for Razorpay-paid orders and handles network failures safely', async () => {
    const { svc } = makeDeps({ paymentRow: { id: 'p1', orderId: 'ord_1', provider: 'razorpay', providerRef: 'pay_rzp_1', amountPaise: 14700 } });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'rfnd_1', payment_id: 'pay_rzp_1', amount: 14700, status: 'processed' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await svc.refundGatewayPayment('ord_1', 'Customer requested cancel', 'staff_1');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.razorpay.com/v1/payments/pay_rzp_1/refund',
      expect.objectContaining({ method: 'POST' }),
    );

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ETIMEDOUT'); }));
    await expect(svc.createGatewayOrder('ord_1', 'cust_1')).rejects.toMatchObject({ status: 502, response: { code: 'PAYMENT_GATEWAY_ERROR' } });
  });
});
