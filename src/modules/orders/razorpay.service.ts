import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { OrderDto, RazorpayOrderDto } from '../../shared';
import { AuditService } from '../../common/audit.service';
import { appError } from '../../common/errors';
import { config } from '../../config';
import { PrismaService } from '../../prisma/prisma.service';
import { SettingsService } from '../settings/settings';
import { OrdersService } from './orders.service';

const RAZORPAY_TIMEOUT_MS = 15_000;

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

interface RazorpayRefundResponse {
  id: string;
  payment_id: string;
  amount: number;
  status: string;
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
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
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
    let res: Response;
    try {
      res = await fetch(`https://api.razorpay.com/v1${path}`, {
        ...init,
        signal: AbortSignal.timeout(RAZORPAY_TIMEOUT_MS),
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Network error';
      this.log.error(`Razorpay ${path} network/timeout error: ${msg}`);
      throw appError(502, 'PAYMENT_GATEWAY_ERROR', 'Unable to reach Razorpay right now. Please try again or pay at the counter.');
    }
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
    if (order.totalPaise <= 0) {
      throw appError(400, 'INVALID_AMOUNT', 'Order amount must be positive.');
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

    this.log.log(JSON.stringify({ event: 'razorpay.order_created', orderId: order.id, rzpOrderId: rzpOrder.id, amountPaise: rzpOrder.amount }));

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
      this.log.warn(JSON.stringify({ event: 'razorpay.signature_invalid', orderId, rzpOrderId: body.razorpayOrderId, rzpPaymentId: body.razorpayPaymentId }));
      throw appError(400, 'INVALID_SIGNATURE', 'Payment signature verification failed.');
    }

    const [payment, rzpOrder] = await Promise.all([
      this.rzpFetch<RazorpayPaymentResponse>(`/payments/${encodeURIComponent(body.razorpayPaymentId)}`),
      this.rzpFetch<RazorpayOrderResponse>(`/orders/${encodeURIComponent(body.razorpayOrderId)}`),
    ]);

    if (payment.order_id !== body.razorpayOrderId || (rzpOrder.receipt && rzpOrder.receipt !== order.id)) {
      this.log.warn(JSON.stringify({ event: 'razorpay.order_mismatch', orderId, rzpOrderId: body.razorpayOrderId, rzpPaymentId: body.razorpayPaymentId }));
      throw appError(400, 'PAYMENT_MISMATCH', 'Payment does not match this order.');
    }
    if (payment.currency !== 'INR' || payment.amount !== order.totalPaise) {
      this.log.warn(JSON.stringify({ event: 'razorpay.amount_mismatch', orderId, expected: order.totalPaise, actual: payment.amount, currency: payment.currency }));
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

    try {
      const confirmed = await this.orders.confirmPayment(orderId, {
        provider: 'razorpay',
        providerRef: body.razorpayPaymentId,
        method: 'ONLINE',
        amountPaise: order.totalPaise,
        recordedBy: null,
      });
      this.log.log(JSON.stringify({ event: 'razorpay.payment_verified', orderId, rzpPaymentId: body.razorpayPaymentId, amountPaise: order.totalPaise }));
      return confirmed;
    } catch (e) {
      const code = (e as { response?: { code?: string } })?.response?.code;
      if (code === 'ORDER_ALREADY_PAID' || code === 'ORDER_NOT_PAYABLE') {
        this.log.error(JSON.stringify({ event: 'razorpay.duplicate_or_late_charge', orderId, rzpPaymentId: body.razorpayPaymentId, amountPaise: order.totalPaise, code }));
        await this.audit.log(null, 'payment.duplicate_detected', 'Order', orderId, {
          provider: 'razorpay',
          providerRef: body.razorpayPaymentId,
          amountPaise: order.totalPaise,
          reason: code,
        }).catch(() => {});
      }
      throw e;
    }
  }

  async refundGatewayPayment(orderId: string, reason: string, actorId: string): Promise<void> {
    const payment = await this.prisma.payment.findFirst({
      where: { orderId, provider: 'razorpay' },
      orderBy: { createdAt: 'desc' },
    });
    if (!payment) return;
    const res = await this.rzpFetch<RazorpayRefundResponse>(`/payments/${encodeURIComponent(payment.providerRef)}/refund`, {
      method: 'POST',
      body: JSON.stringify({
        amount: payment.amountPaise,
        notes: { orderId, reason: reason.slice(0, 200), actorId },
      }),
    });
    this.log.log(JSON.stringify({ event: 'razorpay.refund_initiated', orderId, rzpPaymentId: payment.providerRef, rzpRefundId: res.id, status: res.status }));
  }

  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ ok: true }> {
    const secret = config.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || config.PAYMENT_PROVIDER !== 'razorpay') {
      throw appError(404, 'NOT_FOUND', 'Razorpay webhook is not configured.');
    }
    if (!rawBody || !signature || !verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
      this.log.warn(JSON.stringify({ event: 'razorpay.webhook_rejected', reason: 'invalid_signature' }));
      throw appError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature.');
    }
    let event: {
      event?: string;
      payload?: {
        payment?: { entity?: RazorpayPaymentResponse };
        order?: { entity?: RazorpayOrderResponse };
      };
    };
    try {
      event = JSON.parse(rawBody.toString('utf8')) as typeof event;
    } catch {
      throw appError(400, 'INVALID_PAYLOAD', 'Malformed webhook JSON payload.');
    }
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

    try {
      await this.orders.confirmPayment(orderId, {
        provider: 'razorpay',
        providerRef: payment.id,
        method: 'ONLINE',
        amountPaise: payment.amount,
        recordedBy: null,
      });
      this.log.log(JSON.stringify({ event: 'razorpay.webhook_confirmed', webhookEvent: event.event, orderId, rzpPaymentId: payment.id }));
    } catch (e) {
      const code = (e as { response?: { code?: string } })?.response?.code;
      if (code === 'ORDER_ALREADY_PAID' || code === 'ORDER_NOT_PAYABLE' || code === 'AMOUNT_MISMATCH') {
        this.log.error(JSON.stringify({ event: 'razorpay.webhook_reconciliation_needed', orderId, rzpPaymentId: payment.id, amountPaise: payment.amount, code }));
        await this.audit.log(null, 'payment.webhook_conflict', 'Order', orderId, {
          provider: 'razorpay',
          providerRef: payment.id,
          amountPaise: payment.amount,
          code,
        }).catch(() => {});
        return { ok: true };
      }
      throw e;
    }
    return { ok: true };
  }
}
