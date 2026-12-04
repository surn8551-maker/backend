import { Controller, Get, Header, Module, Param, Query, UseGuards } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  paginationSchema,
  reportQuerySchema,
  toCsv,
  type CustomerDto,
  type Paged,
  type SalesReportDto,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { branchScopeList, branchWhere, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { istRange } from '../../common/util';
import { DEMO_PAYMENT_PROVIDERS, orderInclude, paymentChannelForProvider, toOrderDto } from '../orders/orders.service';
import { AnalyticsController, AnalyticsService } from './analytics';

/** Sales = confirmed (paid) orders that were not cancelled. */
const SETTLED = { not: 'CANCELLED' as const };

@Controller('admin')
@UseGuards(StaffGuard)
export class CustomersController {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  private async withStats(
    rows: { id: string; phone: string; name: string | null; gstin: string | null; createdAt: Date; lastSeenAt: Date; marketingOptIn: boolean; marketingOptOutAt: Date | null }[],
    branchIds?: string[],
  ): Promise<CustomerDto[]> {
    if (rows.length === 0) return [];
    const customerIds = rows.map((r) => r.id);
    const payments = await this.prisma.payment.findMany({
      where: {
        provider: { notIn: [...DEMO_PAYMENT_PROVIDERS] },
        order: {
          customerId: { in: customerIds },
          ...branchWhere(branchIds),
          status: SETTLED,
          paymentStatus: 'PAID',
          customer: { phone: { not: { startsWith: 'demo:' } } },
        },
      },
      select: {
        orderId: true,
        provider: true,
        amountPaise: true,
        order: { select: { customerId: true } },
      },
    });
    const stats = new Map<string, { orderIds: Set<string>; onlinePaidPaise: number; counterPaidPaise: number }>();
    for (const p of payments) {
      const channel = paymentChannelForProvider(p.provider);
      if (!channel) continue;
      const cid = p.order.customerId;
      let entry = stats.get(cid);
      if (!entry) {
        entry = { orderIds: new Set<string>(), onlinePaidPaise: 0, counterPaidPaise: 0 };
        stats.set(cid, entry);
      }
      entry.orderIds.add(p.orderId);
      if (channel === 'ONLINE') entry.onlinePaidPaise += p.amountPaise;
      else entry.counterPaidPaise += p.amountPaise;
    }
    return rows.map((r) => {
      const s = stats.get(r.id);
      const onlinePaidPaise = s?.onlinePaidPaise ?? 0;
      const counterPaidPaise = s?.counterPaidPaise ?? 0;
      return {
        id: r.id,
        phone: r.phone,
        name: r.name,
        gstin: r.gstin,
        createdAt: r.createdAt.toISOString(),
        lastSeenAt: r.lastSeenAt.toISOString(),
        orderCount: s?.orderIds.size ?? 0,
        totalSpentPaise: onlinePaidPaise + counterPaidPaise,
        onlinePaidPaise,
        counterPaidPaise,
        marketingOptIn: r.marketingOptIn && !r.marketingOptOutAt,
      };
    });
  }

  @Get('customers')
  @Perm('customers.view')
  async list(@Query(new ZodPipe(paginationSchema)) q: z.infer<typeof paginationSchema>, @CurrentStaff() s: StaffPrincipal): Promise<Paged<CustomerDto>> {
    const branchIds = branchScopeList(s);
    const branchFilter: Prisma.CustomerWhereInput = branchIds ? { orders: { some: branchWhere(branchIds) } } : {};
    const searchFilter: Prisma.CustomerWhereInput = q.q
      ? { OR: [{ phone: { contains: q.q } }, { name: { contains: q.q, mode: 'insensitive' } }, { gstin: { contains: q.q.toUpperCase() } }] }
      : {};
    const where: Prisma.CustomerWhereInput = { phone: { not: { startsWith: 'demo:' } }, ...branchFilter, ...searchFilter };
    const [total, rows] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({ where, orderBy: { lastSeenAt: 'desc' }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    ]);
    return { items: await this.withStats(rows, branchIds), total, page: q.page, pageSize: q.pageSize };
  }

  @Get('customers/export.csv')
  @Perm('customers.export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="customers.csv"')
  @Header('Cache-Control', 'no-store')
  async exportCsv(@CurrentStaff() s: StaffPrincipal): Promise<string> {
    const branchIds = branchScopeList(s);
    const rows = await this.withStats(
      await this.prisma.customer.findMany({
        where: { phone: { not: { startsWith: 'demo:' } }, ...(branchIds ? { orders: { some: branchWhere(branchIds) } } : {}) },
        orderBy: { createdAt: 'asc' },
        take: 50_000,
      }),
      branchIds,
    );
    await this.audit.log(s.id, 'customers.export', 'Customer', null, { count: rows.length });
    return toCsv(
      ['Phone', 'Name', 'GSTIN', 'Orders', 'Online paid (INR)', 'Counter paid (INR)', 'Total spent (INR)', 'WhatsApp offers opt-in', 'First seen', 'Last seen'],
      rows.map((r) => [
        r.phone,
        r.name,
        r.gstin,
        r.orderCount,
        ((r.onlinePaidPaise ?? 0) / 100).toFixed(2),
        ((r.counterPaidPaise ?? 0) / 100).toFixed(2),
        ((r.totalSpentPaise ?? 0) / 100).toFixed(2),
        r.marketingOptIn ? 'yes' : 'no',
        r.createdAt,
        r.lastSeenAt,
      ]),
    );
  }

  @Get('customers/:id')
  @Perm('customers.view')
  async detail(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    const c = await this.prisma.customer.findUnique({ where: { id } });
    if (!c || c.phone.startsWith('demo:')) throw notFound('Customer');
    const branchIds = branchScopeList(s);
    const orders = await this.prisma.order.findMany({
      where: { customerId: id, ...branchWhere(branchIds) },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: orderInclude,
    });
    if (branchIds && orders.length === 0) {
      throw appError(403, 'FORBIDDEN', 'You do not have access to this customer');
    }
    const [dto] = await this.withStats([c], branchIds);
    return { customer: dto, orders: orders.map(toOrderDto) };
  }

  @Get('reports/sales')
  @Perm('reports.view')
  async sales(@Query(new ZodPipe(reportQuerySchema)) q: z.infer<typeof reportQuerySchema>, @CurrentStaff() s: StaffPrincipal): Promise<SalesReportDto> {
    const range = istRange(q.from, q.to);
    const at = { ...branchWhere(branchScopeList(s, q.branchId)), customer: { phone: { not: { startsWith: 'demo:' } } } };
    const where: Prisma.OrderWhereInput = { ...at, createdAt: range, status: SETTLED, paymentStatus: 'PAID' };
    const [byBill, byType, cancelled, top, unpaid, refunded] = await Promise.all([
      this.prisma.order.groupBy({ by: ['billType'], where, _count: { _all: true }, _sum: { taxablePaise: true, cgstPaise: true, sgstPaise: true, totalPaise: true } }),
      this.prisma.order.groupBy({ by: ['type'], where, _count: { _all: true } }),
      this.prisma.order.count({ where: { ...at, createdAt: range, status: 'CANCELLED' } }),
      this.prisma.orderItem.groupBy({ by: ['name'], where: { order: where }, _sum: { qty: true, lineTotalPaise: true }, orderBy: { _sum: { qty: 'desc' } }, take: 10 }),
      this.prisma.order.aggregate({ where: { ...at, createdAt: range, status: SETTLED, paymentStatus: 'UNPAID' }, _count: { _all: true }, _sum: { totalPaise: true } }),
      this.prisma.order.aggregate({ where: { ...at, createdAt: range, paymentStatus: 'REFUNDED' }, _count: { _all: true }, _sum: { totalPaise: true } }),
    ]);
    const empty = { orders: 0, taxablePaise: 0, gstPaise: 0, totalPaise: 0 };
    const bb: SalesReportDto['byBillType'] = { GST: { ...empty }, NON_GST: { ...empty } };
    for (const b of byBill) {
      bb[b.billType] = {
        orders: b._count._all,
        taxablePaise: b._sum.taxablePaise ?? 0,
        gstPaise: (b._sum.cgstPaise ?? 0) + (b._sum.sgstPaise ?? 0),
        totalPaise: b._sum.totalPaise ?? 0,
      };
    }
    const bt: SalesReportDto['byType'] = { DINE_IN: 0, TAKEAWAY: 0 };
    for (const t of byType) bt[t.type] = t._count._all;
    return {
      from: q.from,
      to: q.to,
      orders: bb.GST.orders + bb.NON_GST.orders,
      cancelled,
      byBillType: bb,
      byType: bt,
      totalPaise: bb.GST.totalPaise + bb.NON_GST.totalPaise,
      unpaidOrders: unpaid._count._all,
      unpaidPaise: unpaid._sum.totalPaise ?? 0,
      refundedOrders: refunded._count._all,
      refundedPaise: refunded._sum.totalPaise ?? 0,
      topItems: top.map((t) => ({ name: t.name, qty: t._sum.qty ?? 0, totalPaise: t._sum.lineTotalPaise ?? 0 })),
    };
  }
}

@Module({ controllers: [CustomersController, AnalyticsController], providers: [AnalyticsService] })
export class CustomersModule {}
