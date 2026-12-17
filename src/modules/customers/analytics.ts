import { Controller, Get, Injectable, Query, UseGuards } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { analyticsQuerySchema, dateRange, type AnalyticsDto, type AnalyticsTotals } from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { branchScopeList, branchWhere, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { ZodPipe } from '../../common/zod.pipe';
import { addDays, istRange } from '../../common/util';

/** Local (IST) timestamp of an order's payment, used for day/hour/weekday bucketing. */
const LOCAL_PAID = Prisma.sql`(("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')`;
const LOCAL_PAID_O = Prisma.sql`((o."paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')`;

const n = (v: unknown) => Number(v ?? 0);

/**
 * Sales analytics. Counts only orders whose payment is confirmed (paymentStatus = PAID);
 * refunded and cancelled orders are excluded. Sales are bill totals including GST.
 */
@Injectable()
export class AnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  private async totals(from: string, to: string, branchIds?: string[]): Promise<AnalyticsTotals> {
    const { gte, lte } = istRange(from, to);
    const at = branchIds?.length ? Prisma.sql`AND "branchId" IN (${Prisma.join(branchIds)})` : Prisma.empty;
    const atO = branchIds?.length ? Prisma.sql`AND o."branchId" IN (${Prisma.join(branchIds)})` : Prisma.empty;
    const nonDemo = Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "Customer" c WHERE c.id = "Order"."customerId" AND c.phone LIKE 'demo:%')`;
    const nonDemoO = Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "Customer" c WHERE c.id = o."customerId" AND c.phone LIKE 'demo:%')`;
    const [o] = await this.prisma.$queryRaw<{ orders: bigint; sales: bigint | null }[]>`
      SELECT count(*) AS orders, sum("totalPaise") AS sales
      FROM "Order" WHERE "paymentStatus" = 'PAID' AND "paidAt" BETWEEN ${gte} AND ${lte} ${at} ${nonDemo}`;
    const [i] = await this.prisma.$queryRaw<{ items: bigint | null }[]>`
      SELECT sum(oi.qty) AS items FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
      WHERE o."paymentStatus" = 'PAID' AND o."paidAt" BETWEEN ${gte} AND ${lte} ${atO} ${nonDemoO}`;
    const orders = n(o?.orders);
    const sales = n(o?.sales);
    return { orders, salesPaise: sales, itemsSold: n(i?.items), avgOrderPaise: orders ? Math.round(sales / orders) : 0 };
  }

  async analytics(from: string, to: string, branchIds?: string[]): Promise<AnalyticsDto> {
    const { gte, lte } = istRange(from, to);
    const at = branchIds?.length ? Prisma.sql`AND "branchId" IN (${Prisma.join(branchIds)})` : Prisma.empty;
    const atO = branchIds?.length ? Prisma.sql`AND o."branchId" IN (${Prisma.join(branchIds)})` : Prisma.empty;
    const nonDemo = Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "Customer" c WHERE c.id = "Order"."customerId" AND c.phone LIKE 'demo:%')`;
    const nonDemoO = Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "Customer" c WHERE c.id = o."customerId" AND c.phone LIKE 'demo:%')`;
    const days = dateRange(from, to).length;
    const bucket: AnalyticsDto['bucket'] = days <= 92 ? 'day' : 'month';
    const fmt = bucket === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM';
    const prevTo = addDays(from, -1);
    const prevFrom = addDays(from, -days);
    const paid = Prisma.sql`o."paymentStatus" = 'PAID' AND o."paidAt" BETWEEN ${gte} AND ${lte} ${atO} ${nonDemoO}`;

    const [totals, previous, seriesOrders, seriesItems, products, hours, weekdays, types, bills, menu] = await Promise.all([
      this.totals(from, to, branchIds),
      this.totals(prevFrom, prevTo, branchIds),
      this.prisma.$queryRaw<{ k: string; orders: bigint; sales: bigint }[]>`
        SELECT to_char(${LOCAL_PAID}, ${fmt}) AS k, count(*) AS orders, sum("totalPaise") AS sales
        FROM "Order" WHERE "paymentStatus" = 'PAID' AND "paidAt" BETWEEN ${gte} AND ${lte} ${at} ${nonDemo} GROUP BY k`,
      this.prisma.$queryRaw<{ k: string; items: bigint }[]>`
        SELECT to_char(${LOCAL_PAID_O}, ${fmt}) AS k, sum(oi.qty) AS items
        FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId" WHERE ${paid} GROUP BY k`,
      this.prisma.$queryRaw<{ id: string | null; name: string; category: string; qty: bigint; sales: bigint; orders: bigint }[]>`
        SELECT oi."menuItemId" AS id, COALESCE(mi.name, oi.name) AS name, COALESCE(c.name, 'Removed item') AS category,
               sum(oi.qty) AS qty, sum(oi."lineTotalPaise") AS sales, count(DISTINCT oi."orderId") AS orders
        FROM "OrderItem" oi
        JOIN "Order" o ON o.id = oi."orderId"
        LEFT JOIN "MenuItem" mi ON mi.id = oi."menuItemId"
        LEFT JOIN "Category" c ON c.id = mi."categoryId"
        WHERE ${paid}
        GROUP BY oi."menuItemId", COALESCE(mi.name, oi.name), COALESCE(c.name, 'Removed item')
        ORDER BY qty DESC, sales DESC`,
      this.prisma.$queryRaw<{ h: number; orders: bigint }[]>`
        SELECT extract(hour FROM ${LOCAL_PAID})::int AS h, count(*) AS orders
        FROM "Order" WHERE "paymentStatus" = 'PAID' AND "paidAt" BETWEEN ${gte} AND ${lte} ${at} ${nonDemo} GROUP BY h`,
      this.prisma.$queryRaw<{ d: number; orders: bigint }[]>`
        SELECT extract(dow FROM ${LOCAL_PAID})::int AS d, count(*) AS orders
        FROM "Order" WHERE "paymentStatus" = 'PAID' AND "paidAt" BETWEEN ${gte} AND ${lte} ${at} ${nonDemo} GROUP BY d`,
      this.prisma.order.groupBy({ by: ['type'], where: { paymentStatus: 'PAID', paidAt: { gte, lte }, customer: { phone: { not: { startsWith: 'demo:' } } }, ...branchWhere(branchIds) }, _count: { _all: true } }),
      this.prisma.order.groupBy({ by: ['billType'], where: { paymentStatus: 'PAID', paidAt: { gte, lte }, customer: { phone: { not: { startsWith: 'demo:' } } }, ...branchWhere(branchIds) }, _count: { _all: true } }),
      this.prisma.menuItem.findMany({ where: { deletedAt: null, category: { deletedAt: null } }, select: { id: true, name: true, category: { select: { name: true } } } }),
    ]);

    // Fill every bucket in the range so the trend shows zero days instead of skipping them.
    const keys = bucket === 'day' ? dateRange(from, to) : [...new Set(dateRange(from, to).map((d) => d.slice(0, 7)))];
    const so = new Map(seriesOrders.map((r) => [r.k, r]));
    const si = new Map(seriesItems.map((r) => [r.k, n(r.items)]));
    const series = keys.map((k) => ({ key: k, orders: n(so.get(k)?.orders), salesPaise: n(so.get(k)?.sales), itemsSold: si.get(k) ?? 0 }));

    const productRows = products.map((p) => ({ menuItemId: p.id, name: p.name, category: p.category, qty: n(p.qty), salesPaise: n(p.sales), orders: n(p.orders) }));
    const catMap = new Map<string, { name: string; qty: number; salesPaise: number }>();
    for (const p of productRows) {
      const c = catMap.get(p.category) ?? { name: p.category, qty: 0, salesPaise: 0 };
      c.qty += p.qty;
      c.salesPaise += p.salesPaise;
      catMap.set(p.category, c);
    }
    const sold = new Set(productRows.map((p) => p.menuItemId).filter((id): id is string => id !== null));
    const byHour = Array.from({ length: 24 }, () => 0);
    for (const h of hours) byHour[h.h] = n(h.orders);
    const byWeekday = Array.from({ length: 7 }, () => 0);
    for (const d of weekdays) byWeekday[d.d] = n(d.orders);

    return {
      from,
      to,
      bucket,
      totals,
      previous,
      series,
      products: productRows,
      categories: [...catMap.values()].sort((a, b) => b.salesPaise - a.salesPaise),
      byHour,
      byWeekday,
      byType: {
        DINE_IN: types.find((t) => t.type === 'DINE_IN')?._count._all ?? 0,
        TAKEAWAY: types.find((t) => t.type === 'TAKEAWAY')?._count._all ?? 0,
      },
      byBillType: {
        GST: bills.find((b) => b.billType === 'GST')?._count._all ?? 0,
        NON_GST: bills.find((b) => b.billType === 'NON_GST')?._count._all ?? 0,
      },
      notSold: menu.filter((m) => !sold.has(m.id)).map((m) => ({ menuItemId: m.id, name: m.name, category: m.category.name })),
    };
  }
}

@Controller('admin/reports')
@UseGuards(StaffGuard)
export class AnalyticsController {
  constructor(private readonly svc: AnalyticsService) {}

  @Get('analytics')
  @Perm('reports.view')
  analytics(@Query(new ZodPipe(analyticsQuerySchema)) q: z.infer<typeof analyticsQuerySchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.analytics(q.from, q.to, branchScopeList(s, q.branchId));
  }
}
