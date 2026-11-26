import { Injectable } from '@nestjs/common';
import { maskPhone, type AudienceFilter, type AudiencePreview } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';

export interface AudienceMember {
  customerId: string;
  phone: string;
  name: string | null;
  orders: number;
  spentPaise: number;
  lastOrderAt: Date | null;
}

const DAY = 86_400_000;

/**
 * Resolves an audience from customer + paid-order data. Only customers who opted in to WhatsApp
 * marketing (and have not opted out) are ever returned. Suits a single shop (thousands of customers);
 * move the aggregation into SQL if the customer base grows very large.
 */
@Injectable()
export class AudienceService {
  constructor(private readonly prisma: PrismaService) {}

  async resolve(f: AudienceFilter): Promise<AudienceMember[]> {
    const now = Date.now();
    const customers = await this.prisma.customer.findMany({
      where: {
        marketingOptIn: true,
        marketingOptOutAt: null,
        ...(f.joinedWithinDays ? { createdAt: { gte: new Date(now - f.joinedWithinDays * DAY) } } : {}),
      },
      select: { id: true, phone: true, name: true },
    });
    if (!customers.length) return [];
    const ids = customers.map((c) => c.id);
    const paid = { customerId: { in: ids }, paymentStatus: 'PAID' as const };

    const [stats, byItem, byType] = await Promise.all([
      this.prisma.order.groupBy({ by: ['customerId'], where: paid, _count: { _all: true }, _sum: { totalPaise: true }, _max: { paidAt: true } }),
      f.orderedItemIds?.length
        ? this.prisma.order.findMany({ where: { ...paid, items: { some: { menuItemId: { in: f.orderedItemIds } } } }, select: { customerId: true }, distinct: ['customerId'] })
        : null,
      f.orderType ? this.prisma.order.findMany({ where: { ...paid, type: f.orderType }, select: { customerId: true }, distinct: ['customerId'] }) : null,
    ]);
    const statMap = new Map(stats.map((s) => [s.customerId, s]));
    const itemSet = byItem ? new Set(byItem.map((o) => o.customerId)) : null;
    const typeSet = byType ? new Set(byType.map((o) => o.customerId)) : null;

    return customers
      .map((c) => {
        const s = statMap.get(c.id);
        return {
          customerId: c.id,
          phone: c.phone,
          name: c.name,
          orders: s?._count._all ?? 0,
          spentPaise: s?._sum.totalPaise ?? 0,
          lastOrderAt: s?._max.paidAt ?? null,
        };
      })
      .filter((m) => {
        const last = m.lastOrderAt?.getTime() ?? 0;
        if (f.lastOrderWithinDays && (!last || last < now - f.lastOrderWithinDays * DAY)) return false;
        if (f.noOrderForDays && last && last > now - f.noOrderForDays * DAY) return false;
        if (f.minOrders !== undefined && m.orders < f.minOrders) return false;
        if (f.minSpentPaise !== undefined && m.spentPaise < f.minSpentPaise) return false;
        if (itemSet && !itemSet.has(m.customerId)) return false;
        if (typeSet && !typeSet.has(m.customerId)) return false;
        return true;
      });
  }

  async preview(f: AudienceFilter): Promise<AudiencePreview> {
    const [members, optedInTotal] = await Promise.all([
      this.resolve(f),
      this.prisma.customer.count({ where: { marketingOptIn: true, marketingOptOutAt: null } }),
    ]);
    return {
      count: members.length,
      optedInTotal,
      sample: members
        .sort((a, b) => b.spentPaise - a.spentPaise)
        .slice(0, 10)
        .map((m) => ({ name: m.name, phoneMasked: maskPhone(m.phone), orders: m.orders, spentPaise: m.spentPaise, lastOrderAt: m.lastOrderAt?.toISOString() ?? null })),
    };
  }
}
