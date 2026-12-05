import { Body, Controller, Get, Headers, HttpCode, Module, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  createOrderSchema,
  markPaidSchema,
  orderListQuerySchema,
  quoteOrderSchema,
  razorpayVerifySchema,
  refundSchema,
  updateOrderStatusSchema,
  type CreateOrderInput,
  type QuoteOrderInput,
} from '../../shared';
import { z } from 'zod';
import {
  branchScopeList,
  CHECKOUT_OTP_COOKIE,
  clearCookie,
  CurrentCustomer,
  CurrentStaff,
  CustomerGuard,
  hasValidCheckoutOtp,
  Perm,
  StaffGuard,
  type CustomerPrincipal,
  type StaffPrincipal,
} from '../../common/auth';
import { ZodPipe } from '../../common/zod.pipe';
import { appError } from '../../common/errors';
import { config, isAuthorizedDemoKey } from '../../config';
import { OrdersService } from './orders.service';
import { RazorpayService } from './razorpay.service';

const demoPaySchema = z.object({
  amountPaise: z.number().int().positive(),
});

/** Customer-facing order endpoints. */
@Controller('orders')
@UseGuards(CustomerGuard)
export class CustomerOrdersController {
  constructor(private readonly orders: OrdersService, private readonly jwt: JwtService) {}

  @Post('quote')
  @HttpCode(200)
  quote(@Body(new ZodPipe(quoteOrderSchema)) body: QuoteOrderInput, @CurrentCustomer() c: CustomerPrincipal) {
    return this.orders.quoteDto(body, c.id);
  }

  @Post()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async create(
    @Body(new ZodPipe(createOrderSchema)) body: CreateOrderInput,
    @CurrentCustomer() c: CustomerPrincipal,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!(await hasValidCheckoutOtp(this.jwt, req, c.id))) {
      throw appError(401, 'OTP_REQUIRED', 'Please verify your mobile number to continue checkout');
    }
    const order = await this.orders.create(c.id, body);
    clearCookie(res, CHECKOUT_OTP_COOKIE);
    return order;
  }

  /** Customer cancels their own order while it is still unpaid. */
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @CurrentCustomer() c: CustomerPrincipal) {
    return this.orders.cancelUnpaidByCustomer(id, c.id);
  }

  @Get('mine')
  mine(@CurrentCustomer() c: CustomerPrincipal) {
    return this.orders.listMine(c.id);
  }

  @Get(':id')
  get(@Param('id') id: string, @CurrentCustomer() c: CustomerPrincipal) {
    return this.orders.getForCustomer(id, c.id);
  }
}

/**
 * Payment entry points. Until a real gateway is integrated:
 *  - "counter": cashier records cash/UPI/card in admin (AdminOrdersController.markPaid)
 *  - "mock":    test-only button for the customer (disabled in production by config validation)
 * A real gateway adds: POST /payments/webhook/:provider (signature-verified, CSRF-exempt) → confirmPayment().
 */
@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly orders: OrdersService,
    private readonly razorpay: RazorpayService,
  ) {}

  @Post('razorpay/:orderId/order')
  @HttpCode(200)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @UseGuards(CustomerGuard)
  createRazorpayOrder(@Param('orderId') orderId: string, @CurrentCustomer() c: CustomerPrincipal) {
    return this.razorpay.createGatewayOrder(orderId, c.id);
  }

  @Post('razorpay/:orderId/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @UseGuards(CustomerGuard)
  verifyRazorpayPayment(
    @Param('orderId') orderId: string,
    @Body(new ZodPipe(razorpayVerifySchema)) body: z.infer<typeof razorpayVerifySchema>,
    @CurrentCustomer() c: CustomerPrincipal,
  ) {
    return this.razorpay.verifyAndConfirm(orderId, c.id, body);
  }

  @Post('webhook/razorpay')
  @HttpCode(200)
  razorpayWebhook(@Req() req: RawBodyRequest<Request>, @Headers('x-razorpay-signature') sig?: string) {
    return this.razorpay.handleWebhook(req.rawBody, sig);
  }

  @Post('mock/:orderId/complete')
  @HttpCode(200)
  @UseGuards(CustomerGuard)
  async mockComplete(@Param('orderId') orderId: string, @CurrentCustomer() c: CustomerPrincipal) {
    if (config.PAYMENT_PROVIDER !== 'mock' || config.NODE_ENV === 'production') {
      throw appError(404, 'NOT_FOUND', 'Online payment is not available yet. Please pay at the counter.');
    }
    const order = await this.orders.getForCustomer(orderId, c.id);
    return this.orders.confirmPayment(orderId, {
      provider: 'mock',
      providerRef: `mock_${orderId}`,
      method: 'ONLINE',
      amountPaise: order.totalPaise,
      recordedBy: null,
    });
  }

  @Post('demo/:orderId/complete')
  @HttpCode(200)
  @UseGuards(CustomerGuard)
  async demoComplete(
    @Param('orderId') orderId: string,
    @Body(new ZodPipe(demoPaySchema)) body: z.infer<typeof demoPaySchema>,
    @CurrentCustomer() c: CustomerPrincipal,
    @Headers('x-lfc-demo-key') demoKey?: string,
  ) {
    if (!isAuthorizedDemoKey(demoKey)) {
      throw appError(403, 'FORBIDDEN', 'Simulated payment is only available for demo orders');
    }
    return this.orders.confirmDemoPayment(orderId, {
      customerId: c.id,
      amountPaise: body.amountPaise,
      method: 'ONLINE',
      recordedBy: null,
    });
  }
}

@Controller('admin/orders')
@UseGuards(StaffGuard)
export class AdminOrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly razorpay: RazorpayService,
  ) {}

  @Get()
  @Perm('orders.view')
  list(@Query(new ZodPipe(orderListQuerySchema)) q: z.infer<typeof orderListQuerySchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.list(q, branchScopeList(s, q.branchId));
  }

  @Get('kitchen')
  @Perm('orders.kitchen', 'orders.payment')
  kitchen(@Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.kitchenQueue(branchScopeList(s, branchId));
  }

  @Get('awaiting-payment')
  @Perm('orders.payment', 'orders.view')
  awaitingPayment(@Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.awaitingPayment(branchScopeList(s, branchId));
  }

  @Get('today-summary')
  @Perm('orders.payment', 'orders.view')
  todaySummary(@Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.todaySummary(branchScopeList(s, branchId));
  }

  @Get(':id')
  @Perm('orders.view')
  get(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.getById(id, branchScopeList(s));
  }

  /** Cashier records cash payment received at the counter. One counter payment per order. */
  @Post(':id/mark-paid')
  @HttpCode(200)
  @Perm('orders.payment')
  async markPaid(@Param('id') id: string, @Body(new ZodPipe(markPaidSchema)) b: z.infer<typeof markPaidSchema>, @CurrentStaff() s: StaffPrincipal) {
    if (b.method !== 'CASH') {
      throw appError(400, 'VALIDATION', 'Pay at counter accepts Cash only', { fieldErrors: { method: ['Cash only'] } });
    }
    const o = await this.orders.getById(id, branchScopeList(s));
    if (o.customerPhone.startsWith('demo:')) {
      return this.orders.confirmDemoPayment(id, {
        amountPaise: o.totalPaise,
        method: b.method,
        recordedBy: s.id,
      });
    }
    return this.orders.confirmPayment(id, {
      provider: 'counter',
      providerRef: `counter_${id}`,
      method: b.method,
      amountPaise: o.totalPaise,
      recordedBy: s.id,
    });
  }

  /** Owner marks a paid order as refunded (service not provided). */
  @Post(':id/refund')
  @HttpCode(200)
  @Perm('orders.refund')
  async refund(@Param('id') id: string, @Body(new ZodPipe(refundSchema)) b: { reason: string }, @CurrentStaff() s: StaffPrincipal) {
    await this.orders.getById(id, branchScopeList(s));
    await this.razorpay.refundGatewayPayment(id, b.reason, s.id);
    return this.orders.refund(id, b.reason, s);
  }

  /** Called by the shop's printer device before auto-printing a new order. */
  @Post(':id/print-claim')
  @HttpCode(200)
  @Perm('orders.view')
  claimPrint(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.claimPrint(id, branchScopeList(s));
  }

  /** Safe idempotent retry for WhatsApp receipt delivery on a paid order. */
  @Post(':id/retry-receipt')
  @HttpCode(200)
  @Perm('orders.payment', 'orders.view')
  retryReceipt(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.orders.retryWhatsAppReceipt(id, branchScopeList(s));
  }

  /** Permission depends on the target status; checked in OrdersService.updateStatus. */
  @Patch(':id/status')
  @Perm('orders.kitchen', 'orders.cancel')
  async status(@Param('id') id: string, @Body(new ZodPipe(updateOrderStatusSchema)) b: z.infer<typeof updateOrderStatusSchema>, @CurrentStaff() s: StaffPrincipal) {
    await this.orders.getById(id, branchScopeList(s));
    return this.orders.updateStatus(id, b.status, s, b.reason);
  }
}

@Controller('bills')
export class BillsController {
  constructor(
    private readonly orders: OrdersService,
    private readonly razorpay: RazorpayService,
  ) {}

  @Get(':token')
  bill(@Param('token') token: string) {
    return this.orders.billByToken(token);
  }
}

@Module({
  providers: [OrdersService, RazorpayService],
  controllers: [CustomerOrdersController, PaymentsController, AdminOrdersController, BillsController],
  exports: [OrdersService],
})
export class OrdersModule {}
