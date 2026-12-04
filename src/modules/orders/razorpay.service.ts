import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { OrderDto, RazorpayOrderDto } from '../../shared';
import { appError } from '../../common/errors';
import { config } from '../../config';
import { SettingsService } from '../settings/settings';
import { OrdersService } from './orders.service';

interface RazorpayOrderResponse {
  id: string;
  amount: number;
  currency: string;
  receipt?: string;
}

interface RazorpayPaymentResponse {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  notes?: Record<string, string>;
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length || ab.length === 0) return false;
  return timingSafeEqual(ab, bb);
}

export function verifyRazorpaySignature(
  razorpayOrderId: string,
  razorpayPaymentId: string,
  signature: string,
  secret: string,
): boolean {
  const expected = createHmac('sha256', secret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');
  return safeEqualHex(expected, signature);
}

export function verifyRazorpayWebhookSignature(rawBody: Buffer, signature: string, secret: string): boolean {
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature);
}

@Injectable()
export class RazorpayService {
  private readonly log = new Logger('Razorpay');

  constructor(
    private readonly orders: OrdersService,
    private readonly settings: SettingsService,
  ) {}

  private credentials(): { keyId: string; keySecret: string; authHeader: string } {
    if (config.PAYMENT_PROVIDER !== 'razorpay' || !config.RAZORPAY_KEY_ID || !config.RAZORPAY_KEY_SECRET) {
      throw appError(404, 'NOT_FOUND', 'Online payment is not enabled.');
    }
    const authHeader = `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}`;
    return { keyId: config.RAZORPAY_KEY_ID, keySecret: config.RAZORPAY_KEY_SECRET, authHeader };
  }

  private async rzpFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
    const { authHeader } = this.credentials();
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      ...init,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* non-json error */
    }
    if (!res.ok) {
      const errObj = json.error as { description?: string } | undefined;
      const msg = errObj?.description || `Razorpay request failed (${res.status})`;
      this.log.error(`Razorpay ${path} failed (${res.status}): ${msg}`);
      throw appError(502, 'PAYMENT_GATEWAY_ERROR', 'Unable to reach Razorpay right now. Please try again or pay at the counter.');
    }
    return json as T;
  }

  async createGatewayOrder(orderId: string, customerId: string): Promise<RazorpayOrderDto> {
    const { keyId } = this.credentials();
    const order = await this.orders.getForCustomer(orderId, customerId);
    if (order.customerPhone.startsWith('demo:')) {
      throw appError(403, 'DEMO_ORDER', 'Demo orders cannot use real online payments.');
    }
    if (order.status === 'CANCELLED') {
      throw appError(409, 'ORDER_NOT_PAYABLE', 'This order was cancelled.');
    }
    if (order.paymentStatus === 'PAID') {
      throw appError(409, 'ORDER_ALREADY_PAID', 'This order is already paid.');
    }
    const [rzpOrder, shop] = await Promise.all([
      this.rzpFetch<RazorpayOrderResponse>('/orders', {
        method: 'POST',
        body: JSON.stringify({
          amount: order.totalPaise,
          currency: 'INR',
          receipt: order.id,
          payment_capture: 1,
          notes: { orderId: order.id, branchCode: order.branch.code },
        }),
      }),
      this.settings.getRow(),
    ]);

    return {
      keyId,
      razorpayOrderId: rzpOrder.id,
      amountPaise: rzpOrder.amount,
      currency: 'INR',
      orderId: order.id,
      orderNo: order.orderNo,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerEmail: null,
      shopName: shop.shopName,
    };
  }

  async verifyAndConfirm(
    orderId: string,
    customerId: string,
    body: { razorpayOrderId: string; razorpayPaymentId: string; razorpaySignature: string },
  ): Promise<OrderDto> {
    const { keySecret } = this.credentials();
    const order = await this.orders.getForCustomer(orderId, customerId);
    if (order.paymentStatus === 'PAID') return order;

    if (!verifyRazorpaySignature(body.razorpayOrderId, body.razorpayPaymentId, body.razorpaySignature, keySecret)) {
      throw appError(400, 'INVALID_SIGNATURE', 'Payment signature verification failed.');
    }

    const [payment, rzpOrder] = await Promise.all([
      this.rzpFetch<RazorpayPaymentResponse>(`/payments/${encodeURIComponent(body.razorpayPaymentId)}`),
      this.rzpFetch<RazorpayOrderResponse>(`/orders/${encodeURIComponent(body.razorpayOrderId)}`),
    ]);

    if (payment.order_id !== body.razorpayOrderId || (rzpOrder.receipt && rzpOrder.receipt !== order.id)) {
      throw appError(400, 'PAYMENT_MISMATCH', 'Payment does not match this order.');
    }
    if (payment.currency !== 'INR' || payment.amount !== order.totalPaise) {
      throw appError(400, 'AMOUNT_MISMATCH', 'Paid amount does not match the bill total.');
    }

    let status = payment.status;
    if (status === 'authorized') {
      const captured = await this.rzpFetch<RazorpayPaymentResponse>(`/payments/${encodeURIComponent(body.razorpayPaymentId)}/capture`, {
        method: 'POST',
        body: JSON.stringify({ amount: order.totalPaise, currency: 'INR' }),
      });
      status = captured.status;
    }
    if (status !== 'captured') {
      throw appError(409, 'PAYMENT_NOT_CAPTURED', 'Payment has not completed yet.');
    }

    return this.orders.confirmPayment(orderId, {
      provider: 'razorpay',
      providerRef: body.razorpayPaymentId,
      method: 'ONLINE',
      amountPaise: order.totalPaise,
      recordedBy: null,
    });
  }

  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ ok: true }> {
    const secret = config.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || config.PAYMENT_PROVIDER !== 'razorpay') {
      throw appError(404, 'NOT_FOUND', 'Razorpay webhook is not configured.');
    }
    if (!rawBody || !signature || !verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
      throw appError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature.');
    }
    const event = JSON.parse(rawBody.toString('utf8')) as {
      event?: string;
      payload?: {
        payment?: { entity?: RazorpayPaymentResponse };
        order?: { entity?: RazorpayOrderResponse };
      };
    };
    if (event.event !== 'payment.captured' && event.event !== 'order.paid') {
      return { ok: true };
    }
    const payment = event.payload?.payment?.entity;
    if (!payment || payment.status !== 'captured' || payment.currency !== 'INR') {
      return { ok: true };
    }
    let orderId = payment.notes?.orderId ?? event.payload?.order?.entity?.receipt;
    if (!orderId && payment.order_id) {
      const rzpOrder = await this.rzpFetch<RazorpayOrderResponse>(`/orders/${encodeURIComponent(payment.order_id)}`);
      orderId = rzpOrder.receipt;
    }
    if (!orderId) return { ok: true };

    await this.orders.confirmPayment(orderId, {
      provider: 'razorpay',
      providerRef: payment.id,
      method: 'ONLINE',
      amountPaise: payment.amount,
      recordedBy: null,
    });
    return { ok: true };
  }
}
