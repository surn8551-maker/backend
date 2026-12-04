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

import { RazorpayService, verifyRazorpaySignature } from './razorpay.service';

describe('RazorpayService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies HMAC-SHA256 checkout signature accurately', () => {
    const sig = createHmac('sha256', 'rzp_secret_abcdef').update('order_rzp_1|pay_rzp_1').digest('hex');
    expect(verifyRazorpaySignature('order_rzp_1', 'pay_rzp_1', sig, 'rzp_secret_abcdef')).toBe(true);
    expect(verifyRazorpaySignature('order_rzp_1', 'pay_rzp_1', 'bad_sig', 'rzp_secret_abcdef')).toBe(false);
  });

  it('creates a Razorpay order and confirms payment after signature & server amount verification', async () => {
    const orderDto: any = {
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
      confirmPayment: vi.fn(async () => ({ ...orderDto, paymentStatus: 'PAID', status: 'COMPLETED' })),
    };
    const settingsSvc: any = {
      getRow: vi.fn(async () => ({ shopName: 'Lakhan Food Corner' })),
    };

    const fetchMock = vi.fn(async (url: string) => {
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
    });
    vi.stubGlobal('fetch', fetchMock);

    const svc = new RazorpayService(ordersSvc, settingsSvc);

    const created = await svc.createGatewayOrder('ord_1', 'cust_1');
    expect(created).toMatchObject({
      keyId: 'rzp_test_123456',
      razorpayOrderId: 'order_rzp_1',
      amountPaise: 14700,
      currency: 'INR',
      orderId: 'ord_1',
      shopName: 'Lakhan Food Corner',
    });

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

  it('rejects invalid signature before calling Razorpay API', async () => {
    const ordersSvc: any = {
      getForCustomer: vi.fn(async () => ({
        id: 'ord_1',
        totalPaise: 14700,
        status: 'PLACED',
        paymentStatus: 'UNPAID',
        customerPhone: '9876543210',
        branch: { id: 'br_1', code: 'LFC', name: 'Main' },
      })),
      confirmPayment: vi.fn(),
    };
    const svc = new RazorpayService(ordersSvc, { getRow: vi.fn() } as any);
    await expect(
      svc.verifyAndConfirm('ord_1', 'cust_1', {
        razorpayOrderId: 'order_rzp_1',
        razorpayPaymentId: 'pay_rzp_1',
        razorpaySignature: 'wrong',
      }),
    ).rejects.toMatchObject({ status: 400, response: { code: 'INVALID_SIGNATURE' } });
    expect(ordersSvc.confirmPayment).not.toHaveBeenCalled();
  });
});
