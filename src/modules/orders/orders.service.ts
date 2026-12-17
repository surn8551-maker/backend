import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma, type PaymentMethod } from '@prisma/client';
import {
  canTransition,
  computeBill,
  financialYear,
  formatInvoiceNumber,
  hasPermission,
  type BillDto,
  type CreateOrderInput,
  type OrderDto,
  type OrderStatus,
  type Paged,
  type PaymentChannel,
  type QuoteDto,
  type QuoteOrderInput,
  type TodayCollectionSummary,
} from '../../shared';
import { z } from 'zod';
import { orderListQuerySchema } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { config } from '../../config';
import { assertBranchAccess } from '../../common/auth';
import { SettingsService } from '../settings/settings';
import { NotificationsService } from '../notifications/notifications';
import { BranchesService, CouponsService } from '../branches/branches';
import { PrintingService } from '../printing/printing';
import { atBranch, offersAt, toOfferRule } from '../menu/menu';
import { appError, notFound } from '../../common/errors';
import { branchWhere, type StaffPrincipal } from '../../common/auth';
import { iso, istRange, randomToken } from '../../common/util';
import { toShopDate } from '../../shared';

export const DEMO_PAYMENT_PROVIDERS = ['demo', 'demo_counter', 'mock'] as const;

export function paymentChannelForProvider(provider: string | null | undefined): PaymentChannel | null {
  if (!provider) return null;
  const p = provider.trim().toLowerCase();
  if (!p || (DEMO_PAYMENT_PROVIDERS as readonly string[]).includes(p)) return null;
  return p === 'counter' ? 'COUNTER' : 'ONLINE';
}

export const orderInclude = {
  items: true,
  branch: true,
  table: true,
  customer: true,
  invoice: true,
  payments: { orderBy: { createdAt: 'desc' as const }, take: 1 },
} satisfies Prisma.OrderInclude;
type OrderRow = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export function toOrderDto(o: OrderRow): OrderDto {
  return {
    id: o.id,
    branch: { id: o.branch.id, code: o.branch.code, name: o.branch.name },
    couponCode: o.couponCode,
    couponDiscountPaise: o.couponDiscountPaise,
    orderNo: o.orderNo,
    type: o.type,
    status: o.status,
    billType: o.billType,
    tableLabel: o.table?.label ?? null,
    customerName: o.customerName,
    customerPhone: o.customer.phone,
    customerGstin: o.customerGstin,
    note: o.note,
    subtotalPaise: o.subtotalPaise,
    discountPaise: o.discountPaise,
    taxablePaise: o.taxablePaise,
    gstRateBp: o.gstRateBp,
    cgstPaise: o.cgstPaise,
    sgstPaise: o.sgstPaise,
    totalPaise: o.totalPaise,
    paymentStatus: o.paymentStatus,
    paymentMethod: o.payments[0]?.method ?? null,
    paymentChannel: paymentChannelForProvider(o.payments[0]?.provider),
    printedAt: iso(o.printedAt),
    receiptSentAt: iso(o.receiptSentAt),
    invoiceNumber: o.invoice?.number ?? null,
    billToken: o.invoice ? o.billToken : null,
    cancelReason: o.cancelReason,
    createdAt: o.createdAt.toISOString(),
    paidAt: iso(o.paidAt),
    refundedAt: iso(o.refundedAt),
    readyAt: iso(o.readyAt),
    completedAt: iso(o.completedAt),
    items: o.items.map((i) => ({
      id: i.id,
      menuItemId: i.menuItemId,
      variantId: i.variantId ?? null,
      variantLabel: i.variantLabel ?? null,
      name: i.name,
      qty: i.qty,
      unitPricePaise: i.unitPricePaise,
      discountPaise: i.discountPaise,
      lineTotalPaise: i.lineTotalPaise,
      couponDiscountPaise: i.couponDiscountPaise,
    })),
  };
}

/** Status changes and the permission each one needs (any listed permission suffices). */
const STATUS_PERMS: Partial<Record<OrderStatus, Parameters<typeof hasPermission>[1][]>> = {
  PREPARING: ['orders.kitchen'],
  READY: ['orders.kitchen'],
  COMPLETED: ['orders.kitchen'],
  CANCELLED: ['orders.cancel'],
};

const MAX_ORDERS_PER_10_MIN = 5;
/** Auto-print only orders paid within this window. */
const AUTO_PRINT_WINDOW_MS = 2 * 60 * 60 * 1000;

const TIMESTAMP_FIELD: Partial<Record<OrderStatus, keyof Prisma.OrderUpdateInput>> = {
  PREPARING: 'preparingAt',
  READY: 'readyAt',
  COMPLETED: 'completedAt',
  CANCELLED: 'cancelledAt',
};

@Injectable()
export class OrdersService {
  private readonly log = new Logger('Orders');

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notify: NotificationsService,
    private readonly branches: BranchesService,
    private readonly coupons: CouponsService,
    @Optional() private readonly printing?: PrintingService,
  ) {}

  /** Server-side price calculation. The client never sends prices. */
  async quote(input: QuoteOrderInput, customerId: string) {
    const branch = await this.branches.openByCode(input.branchCode);
    // Merge duplicate lines for the same (item, variant) pair.
    const lineByKey = new Map<string, { menuItemId: string; variantId?: string; qty: number }>();
    for (const l of input.items) {
      const key = `${l.menuItemId}::${l.variantId ?? ''}`;
      const existing = lineByKey.get(key);
      lineByKey.set(key, {
        menuItemId: l.menuItemId,
        variantId: l.variantId,
        qty: (existing?.qty ?? 0) + l.qty,
      });
    }
    const requestedLines = [...lineByKey.values()];
    if (requestedLines.some((l) => l.qty > 50)) throw appError(400, 'QTY_LIMIT', 'Maximum 50 of one item per order');

    const ids = [...new Set(requestedLines.map((l) => l.menuItemId))];
    const [baseRows, offers, settings] = await Promise.all([
      this.prisma.menuItem.findMany({
        where: { id: { in: ids } },
        include: {
          category: true,
          variants: { orderBy: [{ sortOrder: 'asc' }, { pricePaise: 'asc' }] },
          branchItems: { where: { branchId: branch.id } },
        },
      }),
      this.prisma.offer.findMany({ where: offersAt(branch.id) }),
      this.settings.getRow(),
    ]);
    const rows = baseRows.map((r) => atBranch(r, branch, r.branchItems[0]));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const unavailable = requestedLines
      .filter((l) => {
        const r = byId.get(l.menuItemId);
        if (!r || r.deletedAt || !r.available || !r.category.active || r.category.deletedAt || r.branchId !== branch.id) {
          return true;
        }
        if (r.variants.length > 0) {
          const v = l.variantId ? r.variants.find((x) => x.id === l.variantId) : undefined;
          return !v || !v.available;
        }
        return false;
      })
      .map((l) => l.menuItemId);
    if (unavailable.length) {
      throw appError(409, 'ITEMS_UNAVAILABLE', 'Some items in your cart are no longer available', { unavailableItemIds: [...new Set(unavailable)] });
    }
    const priced = {
      items: requestedLines.map((l) => {
        const r = byId.get(l.menuItemId)!;
        const v = r.variants.length > 0 ? r.variants.find((x) => x.id === l.variantId)! : null;
        return {
          menuItemId: l.menuItemId,
          variantId: v?.id ?? null,
          variantLabel: v?.label ?? null,
          categoryId: r.categoryId,
          name: r.name,
          unitPricePaise: v ? v.pricePaise : r.pricePaise,
          qty: l.qty,
        };
      }),
      offers: offers.map(toOfferRule),
      now: new Date(),
      // The branch's GST switch decides the bill for every order; customers do not choose.
      billType: branch.gstEnabled ? ('GST' as const) : ('NON_GST' as const),
      gstEnabled: branch.gstEnabled,
      gstRateBp: settings.gstRateBp,
    };
    const base = computeBill(priced);
    if (!input.couponCode) return { bill: base, branch, coupon: null, items: priced.items };
    const coupon = await this.coupons.resolve(this.prisma, input.couponCode, { branchId: branch.id, customerId, amountPaise: base.taxablePaise, items: priced.items });
    return { bill: computeBill({ ...priced, coupon }), branch, coupon, items: priced.items };
  }

  async quoteDto(input: QuoteOrderInput, customerId: string): Promise<QuoteDto> {
    const { bill: b, coupon } = await this.quote(input, customerId);
    return {
      couponCode: coupon?.code ?? null,
      couponDiscountPaise: b.couponDiscountPaise,
      billType: b.billType,
      subtotalPaise: b.subtotalPaise,
      discountPaise: b.discountPaise,
      taxablePaise: b.taxablePaise,
      gstRateBp: b.gstRateBp,
      cgstPaise: b.cgstPaise,
      sgstPaise: b.sgstPaise,
      totalPaise: b.totalPaise,
      lines: b.lines.map((l) => ({
        menuItemId: l.menuItemId,
        variantId: l.variantId,
        variantLabel: l.variantLabel,
        name: l.name,
        qty: l.qty,
        lineSubtotalPaise: l.lineSubtotalPaise,
        lineTotalPaise: l.lineTotalPaise,
        couponDiscountPaise: l.couponDiscountPaise,
        offerName: l.offerName,
      })),
    };
  }

  /** Idempotent: retrying with the same idempotencyKey returns the original order. */
  async create(customerId: string, input: CreateOrderInput): Promise<OrderDto> {
    const existing = await this.prisma.order.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: orderInclude });
    if (existing) {
      if (existing.customerId !== customerId) throw appError(409, 'CONFLICT', 'Duplicate request');
      return toOrderDto(existing);
    }

    let tableId: string | null = null;
    if (input.tableToken) {
      const t = await this.prisma.diningTable.findUnique({ where: { token: input.tableToken } });
      if (!t || !t.active) throw appError(400, 'TABLE_INVALID', 'Table QR code is no longer valid. Please rescan or choose takeaway.');
      tableId = t.id;
    }
    if (input.type === 'TAKEAWAY') tableId = null;

    // Orders print in the kitchen without staff approval, so cap how many one number can place.
    const recent = await this.prisma.order.count({
      where: { customerId, status: { not: 'CANCELLED' }, createdAt: { gte: new Date(Date.now() - 10 * 60_000) } },
    });
    if (recent >= MAX_ORDERS_PER_10_MIN) {
      throw appError(429, 'ORDER_LIMIT', 'You have placed several orders just now. Please ask the staff if you need more.', { retryAfterSeconds: 600 });
    }

    const { bill, branch, coupon, items } = await this.quote(input, customerId);
    if (tableId && !branch.isMain) throw appError(400, 'TABLE_INVALID', 'Table QR code is for another branch. Please rescan.');
    const gstin = bill.billType === 'GST' ? input.customerGstin ?? null : null;
    try {
      const order = await this.prisma.$transaction(async (tx) => {
        // Re-check under a row lock so a limited coupon cannot be over-used by simultaneous orders.
        if (coupon) {
          await this.coupons.resolve(tx, coupon.code, { branchId: branch.id, customerId, amountPaise: bill.taxablePaise + bill.couponDiscountPaise, items }, true);
        }
        const o = await tx.order.create({
          data: {
            branchId: branch.id,
            couponId: coupon?.id ?? null,
            couponCode: coupon?.code ?? null,
            couponDiscountPaise: bill.couponDiscountPaise,
            idempotencyKey: input.idempotencyKey,
            customerId,
            tableId,
            type: input.type,
            billType: bill.billType,
            customerName: input.customerName || null,
            customerGstin: gstin,
            note: input.note || null,
            subtotalPaise: bill.subtotalPaise,
            discountPaise: bill.discountPaise,
            taxablePaise: bill.taxablePaise,
            gstRateBp: bill.gstRateBp,
            cgstPaise: bill.cgstPaise,
            sgstPaise: bill.sgstPaise,
            totalPaise: bill.totalPaise,
            billToken: randomToken(18),
            items: {
              create: bill.lines.map((l) => ({
                menuItemId: l.menuItemId,
                variantId: l.variantId,
                variantLabel: l.variantLabel,
                name: l.name,
                unitPricePaise: l.unitPricePaise,
                qty: l.qty,
                discountPaise: l.lineDiscountPaise,
                offerId: l.offerId,
                lineTotalPaise: l.lineTotalPaise,
                couponDiscountPaise: l.couponDiscountPaise,
              })),
            },
            events: { create: { to: 'PLACED' } },
          },
        });
        await tx.customer.update({
          where: { id: customerId },
          data: { lastSeenAt: new Date(), ...(input.customerName ? { name: input.customerName } : {}), ...(gstin ? { gstin } : {}) },
        });
        return tx.order.findUniqueOrThrow({ where: { id: o.id }, include: orderInclude });
      });
      return toOrderDto(order);
    } catch (e) {
      // Two parallel retries with the same key: return the winner.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const o = await this.prisma.order.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: orderInclude });
        if (o && o.customerId === customerId) return toOrderDto(o);
      }
      throw e;
    }
  }

  /**
   * Single entry point for "money received" (cashier at counter, mock gateway, future gateway webhook).
   * Idempotent per (provider, providerRef). Payment completes the order: the bill number is issued,
   * the bill is shared, the kitchen receipt prints and the admin gets a "payment received" popup.
   * There are no manual cooking/ready/served steps; the admin can only refund afterwards.
   */
  async confirmPayment(
    orderId: string,
    p: { provider: string; providerRef: string; method: PaymentMethod; amountPaise: number; recordedBy: string | null },
  ): Promise<OrderDto> {
    const prior = await this.prisma.payment.findUnique({ where: { provider_providerRef: { provider: p.provider, providerRef: p.providerRef } } });
    if (prior) {
      if (prior.orderId !== orderId) throw appError(409, 'CONFLICT', 'Payment reference already used');
      return this.getById(orderId);
    }

    const order = await this.prisma.$transaction(async (tx) => {
      // Row lock: serialises concurrent confirmations for the same order.
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const o = await tx.order.findUnique({ where: { id: orderId }, include: { branch: true, customer: { select: { phone: true } } } });
      if (!o) throw notFound('Order');
      if (o.customer.phone.startsWith('demo:')) {
        throw appError(403, 'DEMO_ORDER', 'Demo orders cannot process real payments or invoices');
      }
      if (o.status === 'CANCELLED') throw appError(409, 'ORDER_NOT_PAYABLE', 'This order was cancelled');
      if (o.paymentStatus === 'PAID') throw appError(409, 'ORDER_ALREADY_PAID', 'This order is already paid');
      if (p.amountPaise !== o.totalPaise) throw appError(400, 'AMOUNT_MISMATCH', 'Paid amount does not match the bill total');
      await tx.payment.create({ data: { orderId, ...p } });
      const now = new Date();
      // Gap-free per series and financial year: the counter row stays locked until commit; a rollback releases the number.
      const existingInvoice = await tx.invoice.findUnique({ where: { orderId } });
      if (!existingInvoice) {
        const fy = financialYear(now);
        const counter = await tx.invoiceCounter.upsert({
          where: { branchId_billType_fy: { branchId: o.branchId, billType: o.billType, fy } },
          create: { branchId: o.branchId, billType: o.billType, fy, next: 2 },
          update: { next: { increment: 1 } },
        });
        const seq = counter.next - 1;
        await tx.invoice.create({
          data: { orderId, branchId: o.branchId, billType: o.billType, fy, seq, number: formatInvoiceNumber(o.billType, fy, seq, o.branch.code), issuedAt: now },
        });
      }
      await tx.orderEvent.create({ data: { orderId, from: o.status, to: 'COMPLETED', actorId: p.recordedBy, note: `paid (${p.provider}:${p.method})` } });
      return tx.order.update({
        where: { id: orderId },
        data: { paymentStatus: 'PAID', paidAt: now, status: 'COMPLETED', completedAt: now },
        include: orderInclude,
      });
    });
    // After commit: share the bill on WhatsApp/Email and enqueue KOT print job. Failures never undo payment.
    void this.printing?.enqueueKotForPaidOrder(order.id, order.branchId);
    void this.dispatchWhatsAppReceipt(order);
    if (order.customer.email) {
      void this.notify.sendPaidOrderEmail(order.customer.email, {
        branchName: order.branch.name,
        orderNo: order.orderNo,
        invoiceNumber: order.invoice!.number,
        totalPaise: order.totalPaise,
        billToken: order.billToken,
        items: order.items.map((i) => ({ name: i.name, qty: i.qty })),
      });
    }
    if (config.OWNER_ALERT_EMAIL) {
      void this.notify.sendOwnerPaymentAlert(config.OWNER_ALERT_EMAIL, {
        branchName: order.branch.name,
        orderNo: order.orderNo,
        invoiceNumber: order.invoice!.number,
        totalPaise: order.totalPaise,
        paymentMethod: order.payments[0]?.method ?? p.method,
        orderType: order.type,
      });
    }
    return toOrderDto(order);
  }

  /**
   * Atomically claims receipt dispatch for a confirmed PAID real order so retries never duplicate WhatsApp receipts.
   * Resets receiptSentAt on delivery failure/skip and logs the failure without affecting payment state.
   */
  private async dispatchWhatsAppReceipt(order: OrderRow): Promise<void> {
    if (order.paymentStatus !== 'PAID' || order.customer.phone.startsWith('demo:') || !order.invoice) return;
    try {
      const claimed = await this.prisma.order.updateMany({
        where: { id: order.id, paymentStatus: 'PAID', receiptSentAt: null },
        data: { receiptSentAt: new Date() },
      });
      if (claimed.count !== 1) return;

      const sent = await this.notify.sendBill(order.customer.phone, {
        orderId: order.id,
        customerName: order.customerName ?? order.customer.name,
        orderNo: order.orderNo,
        totalPaise: order.totalPaise,
        billToken: order.billToken,
        invoiceNumber: order.invoice.number,
      });
      if (!sent) {
        await this.prisma.order.updateMany({
          where: { id: order.id },
          data: { receiptSentAt: null },
        });
      }
    } catch (e) {
      this.log.error(`Receipt dispatch failed for order #${order.orderNo}: ${(e as Error).message}`);
      await this.prisma.order.updateMany({ where: { id: order.id }, data: { receiptSentAt: null } }).catch(() => {});
    }
  }

  /** Safe idempotent retry for WhatsApp receipt on a confirmed PAID real order. */
  async retryWhatsAppReceipt(orderId: string, branchIds?: string[]): Promise<OrderDto> {
    const o = await this.prisma.order.findFirst({ where: { id: orderId, ...branchWhere(branchIds) }, include: orderInclude });
    if (!o) throw notFound('Order');
    if (o.customer.phone.startsWith('demo:')) {
      throw appError(403, 'DEMO_ORDER', 'Demo orders do not send WhatsApp receipts');
    }
    if (o.paymentStatus !== 'PAID' || !o.invoice) {
      throw appError(409, 'NOT_PAID', 'Only paid orders with an invoice can send a WhatsApp receipt');
    }
    if (!o.receiptSentAt) {
      await this.dispatchWhatsAppReceipt(o);
    }
    return this.getById(orderId, branchIds);
  }

  /**
   * Demo-only simulated payment confirmation (both customer Pay Now and counter Mark paid).
   * Verifies demo order, ownership (when customer-initiated), amount, and unpaid status without
   * creating invoices, incrementing tax counters, triggering printer jobs, or sending notifications.
   */
  async confirmDemoPayment(
    orderId: string,
    opts: { customerId?: string; amountPaise: number; method?: PaymentMethod; recordedBy?: string | null },
  ): Promise<OrderDto> {
    const method: PaymentMethod = opts.method ?? 'ONLINE';
    const provider = opts.recordedBy ? 'demo_counter' : 'demo';
    const providerRef = `${provider}_${orderId}`;

    const order = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const o = await tx.order.findUnique({ where: { id: orderId }, include: { customer: { select: { phone: true } } } });
      if (!o || (opts.customerId && o.customerId !== opts.customerId)) throw notFound('Order');
      if (!o.customer.phone.startsWith('demo:')) {
        throw appError(403, 'FORBIDDEN', 'Simulated payment is only allowed for demo orders');
      }
      if (o.status === 'CANCELLED') throw appError(409, 'ORDER_NOT_PAYABLE', 'This order was cancelled');
      if (o.paymentStatus === 'PAID') throw appError(409, 'ORDER_ALREADY_PAID', 'This order is already paid');
      if (opts.amountPaise !== o.totalPaise) throw appError(400, 'AMOUNT_MISMATCH', 'Paid amount does not match the bill total');
      const prior = await tx.payment.findFirst({ where: { orderId } });
      if (prior) throw appError(409, 'ORDER_ALREADY_PAID', 'This order is already paid');

      await tx.payment.create({
        data: { orderId, provider, providerRef, method, amountPaise: o.totalPaise, recordedBy: opts.recordedBy ?? null },
      });
      const now = new Date();
      await tx.orderEvent.create({ data: { orderId, from: o.status, to: 'COMPLETED', actorId: opts.recordedBy ?? null, note: `demo paid (${provider}:${method})` } });
      return tx.order.update({
        where: { id: orderId },
        data: { paymentStatus: 'PAID', paidAt: now, status: 'COMPLETED', completedAt: now },
        include: orderInclude,
      });
    });
    return toOrderDto(order);
  }

  /**
   * The shop's printer device claims a new order; only the first claim succeeds, so each order prints once.
   * Only orders paid recently qualify, so a tablet that was off does not flood the printer with stale
   * tickets when it comes back (those can be printed manually with the Print button).
   */
  async claimPrint(orderId: string, branchIds?: string[]): Promise<{ claimed: boolean }> {
    const r = await this.prisma.order.updateMany({
      where: {
        id: orderId,
        ...branchWhere(branchIds),
        customer: { phone: { not: { startsWith: 'demo:' } } },
        printedAt: null,
        paymentStatus: 'PAID',
        paidAt: { gte: new Date(Date.now() - AUTO_PRINT_WINDOW_MS) },
      },
      data: { printedAt: new Date() },
    });
    return { claimed: r.count === 1 };
  }

  async updateStatus(orderId: string, to: OrderStatus, actor: StaffPrincipal, reason?: string): Promise<OrderDto> {
    const o = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!o) throw notFound('Order');
    if (!canTransition(o.status, to)) throw appError(409, 'INVALID_TRANSITION', `Cannot change from ${o.status} to ${to}`);
    const needed = STATUS_PERMS[to] ?? [];
    // Cancelling once cooking has started, or a paid order (refund needed), is restricted to orders.cancel / orders.refund.
    const restricted = to === 'CANCELLED' && (o.status !== 'PLACED' || o.paymentStatus === 'PAID');
    const perms = restricted ? (o.paymentStatus === 'PAID' ? (['orders.refund'] as const) : (['orders.cancel'] as const)) : needed;
    if (!perms.some((p) => hasPermission(actor.role, p))) throw appError(403, 'FORBIDDEN', 'You do not have permission for this action');
    if (to === 'CANCELLED' && o.paymentStatus === 'PAID' && actor.role !== 'OWNER') {
      throw appError(403, 'FORBIDDEN', 'Only the owner can refund or cancel paid orders');
    }
    if (to === 'PREPARING' && o.paymentStatus !== 'PAID') {
      throw appError(409, 'PAYMENT_PENDING', 'Payment is not confirmed yet for this order');
    }
    if (to === 'CANCELLED' && !reason) throw appError(400, 'VALIDATION', 'A reason is required to cancel', { fieldErrors: { reason: ['Required'] } });

    const tsField = TIMESTAMP_FIELD[to];
    const updated = await this.prisma.$transaction(async (tx) => {
      // Optimistic concurrency: only apply if nobody changed the status meanwhile.
      const r = await tx.order.updateMany({
        where: { id: orderId, status: o.status },
        data: { status: to, ...(tsField ? { [tsField]: new Date() } : {}), ...(to === 'CANCELLED' ? { cancelReason: reason } : {}) },
      });
      if (r.count !== 1) throw appError(409, 'STALE_STATUS', 'This order was updated by someone else. Refresh and try again.');
      await tx.orderEvent.create({ data: { orderId, from: o.status, to, actorId: actor.id, note: reason } });
      return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    });
    if (to === 'READY') void this.notify.sendReady(updated.customer.phone, { orderNo: updated.orderNo, type: updated.type });
    if (to === 'CANCELLED' && o.paymentStatus === 'PAID') {
      this.log.warn(`Paid order #${updated.orderNo} cancelled by ${actor.username}: refund must be processed manually`);
    }
    return toOrderDto(updated);
  }

  /** branchIds limits the lookup to authorised branches; throws 403 if the order belongs to another branch. */
  async getById(id: string, branchIds?: string[]): Promise<OrderDto> {
    const o = await this.prisma.order.findUnique({ where: { id }, include: orderInclude });
    if (!o) throw notFound('Order');
    if (branchIds && !branchIds.includes(o.branchId)) {
      throw appError(403, 'FORBIDDEN', 'You do not have access to this branch');
    }
    return toOrderDto(o);
  }

  async getForCustomer(id: string, customerId: string): Promise<OrderDto> {
    const o = await this.prisma.order.findUnique({ where: { id }, include: orderInclude });
    // Same 404 for "missing" and "not yours" so IDs cannot be probed.
    if (!o || o.customerId !== customerId) throw notFound('Order');
    return toOrderDto(o);
  }

  async listMine(customerId: string): Promise<OrderDto[]> {
    const rows = await this.prisma.order.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 20, include: orderInclude });
    return rows.map(toOrderDto);
  }

  async list(q: z.infer<typeof orderListQuerySchema>, branchIds?: string[]): Promise<Paged<OrderDto>> {
    const qNum = q.q && /^\d+$/.test(q.q) ? Number(q.q) : undefined;
    const createdAt = q.from && q.to
      ? istRange(q.from, q.to)
      : q.from
        ? { gte: istRange(q.from, q.from).gte }
        : q.to
          ? { lte: istRange(q.to, q.to).lte }
          : undefined;
    const where: Prisma.OrderWhereInput = {
      ...branchWhere(branchIds),
      customer: { phone: { not: { startsWith: 'demo:' } } },
      ...(q.status ? { status: q.status } : {}),
      ...(q.type ? { type: q.type } : {}),
      ...(q.billType ? { billType: q.billType } : {}),
      ...(q.paymentStatus ? { paymentStatus: q.paymentStatus } : {}),
      ...(q.paymentMethod ? { payments: { some: { method: q.paymentMethod } } } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(q.q
        ? {
            OR: [
              ...(qNum !== undefined && qNum < 2_147_483_647 ? [{ orderNo: qNum }] : []),
              { customer: { phone: { contains: q.q } } },
              { customerName: { contains: q.q, mode: 'insensitive' as const } },
              { invoice: { number: { contains: q.q, mode: 'insensitive' as const } } },
            ],
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: orderInclude }),
    ]);
    return { items: rows.map(toOrderDto), total, page: q.page, pageSize: q.pageSize };
  }

  /** Authoritative unpaginated collection totals for today, scoped to authorised branches. */
  async todaySummary(branchIds?: string[]): Promise<TodayCollectionSummary> {
    const today = toShopDate(new Date());
    const paidWindow = istRange(today, today);
    const scope = { ...branchWhere(branchIds), customer: { phone: { not: { startsWith: 'demo:' } } } };
    const [paidAgg, refundedAgg, methodGroups] = await Promise.all([
      this.prisma.order.aggregate({
        where: { ...scope, paymentStatus: 'PAID', paidAt: paidWindow },
        _count: { _all: true },
        _sum: { totalPaise: true },
      }),
      this.prisma.order.aggregate({
        where: { ...scope, paymentStatus: 'REFUNDED', paidAt: paidWindow },
        _count: { _all: true },
        _sum: { totalPaise: true },
      }),
      this.prisma.payment.groupBy({
        by: ['method'],
        where: { order: { ...scope, paymentStatus: 'PAID', paidAt: paidWindow } },
        _count: { _all: true },
        _sum: { amountPaise: true },
      }),
    ]);
    const byMethod: TodayCollectionSummary['byMethod'] = {
      CASH: { count: 0, totalPaise: 0 },
      UPI: { count: 0, totalPaise: 0 },
      CARD: { count: 0, totalPaise: 0 },
      ONLINE: { count: 0, totalPaise: 0 },
    };
    for (const g of methodGroups) {
      byMethod[g.method] = { count: g._count._all, totalPaise: g._sum.amountPaise ?? 0 };
    }
    return {
      paidCount: paidAgg._count._all,
      paidTotalPaise: paidAgg._sum.totalPaise ?? 0,
      refundedCount: refundedAgg._count._all,
      refundedTotalPaise: refundedAgg._sum.totalPaise ?? 0,
      byMethod,
    };
  }

  /** Today's paid (and refunded) orders, newest first — feeds Live orders and the payment popup. */
  async kitchenQueue(branchIds?: string[]): Promise<OrderDto[]> {
    const today = toShopDate(new Date());
    const rows = await this.prisma.order.findMany({
      where: { ...branchWhere(branchIds), paymentStatus: { in: ['PAID', 'REFUNDED'] }, paidAt: istRange(today, today) },
      orderBy: { paidAt: 'desc' },
      take: 1000,
      include: orderInclude,
    });
    return rows.map(toOrderDto);
  }

  /**
   * Admin marks a paid order as refunded (service not provided). The money itself is returned
   * outside the app (cash/UPI) until a payment gateway with refunds is connected.
   */
  async refund(orderId: string, reason: string, actor: StaffPrincipal): Promise<OrderDto> {
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
      const o = await tx.order.findUnique({ where: { id: orderId }, include: { customer: { select: { phone: true } } } });
      if (!o) throw notFound('Order');
      if (o.customer.phone.startsWith('demo:')) {
        throw appError(403, 'DEMO_ORDER', 'Demo orders cannot process real refunds');
      }
      assertBranchAccess(actor, o.branchId);
      if (o.paymentStatus === 'REFUNDED') throw appError(409, 'ALREADY_REFUNDED', 'This order is already refunded');
      if (o.paymentStatus !== 'PAID') throw appError(409, 'NOT_PAID', 'Only paid orders can be refunded');
      const now = new Date();
      await tx.orderEvent.create({ data: { orderId, from: o.status, to: 'CANCELLED', actorId: actor.id, note: `refunded: ${reason}` } });
      await tx.auditLog.create({ data: { actorId: actor.id, action: 'order.refund', entity: 'Order', entityId: orderId, data: { amountPaise: o.totalPaise, reason } } });
      return tx.order.update({
        where: { id: orderId },
        data: { paymentStatus: 'REFUNDED', refundedAt: now, refundedById: actor.id, status: 'CANCELLED', cancelledAt: now, cancelReason: reason },
        include: orderInclude,
      });
    });
    void this.notify.sendRefund(updated.customer.phone, { orderNo: updated.orderNo, totalPaise: updated.totalPaise });
    if (updated.customer.email) {
      void this.notify.sendRefundEmail(updated.customer.email, {
        branchName: updated.branch.name,
        orderNo: updated.orderNo,
        totalPaise: updated.totalPaise,
        reason: updated.cancelReason,
      });
    }
    return toOrderDto(updated);
  }

  /** Unpaid orders placed in the last 24 hours (customer still paying online, or paying at the counter). */
  async awaitingPayment(branchIds?: string[]): Promise<OrderDto[]> {
    const rows = await this.prisma.order.findMany({
      where: { ...branchWhere(branchIds), status: 'PLACED', paymentStatus: 'UNPAID', createdAt: { gte: new Date(Date.now() - 24 * 3600_000) } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: orderInclude,
    });
    return rows.map(toOrderDto);
  }

  /** Customer abandons an unpaid order. */
  async cancelUnpaidByCustomer(orderId: string, customerId: string): Promise<OrderDto> {
    const o = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!o || o.customerId !== customerId) throw notFound('Order');
    const r = await this.prisma.order.updateMany({
      where: { id: orderId, status: 'PLACED', paymentStatus: 'UNPAID' },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'Cancelled by customer before payment' },
    });
    if (r.count !== 1) throw appError(409, 'CANNOT_CANCEL', 'This order can no longer be cancelled');
    await this.prisma.orderEvent.create({ data: { orderId, from: 'PLACED', to: 'CANCELLED', note: 'customer' } });
    return this.getById(orderId);
  }

  /** Public bill by unguessable token; exists once payment is confirmed (invoice issued). */
  async billByToken(token: string): Promise<BillDto> {
    const o = await this.prisma.order.findUnique({ where: { billToken: token }, include: orderInclude });
    if (!o || !o.invoice) throw notFound('Bill');
    return { shop: await this.settings.forBranch(o.branch), order: toOrderDto(o) };
  }
}
