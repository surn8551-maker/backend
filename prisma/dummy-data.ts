/**
 * Dummy data for demos (local only). Every record's id starts with "dummy_".
 *   npm run dummy:add     adds it to the two oldest branches
 *   npm run dummy:remove  removes exactly what was added
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { computeBill, dateRange, financialYear, formatInvoiceNumber, toShopDate, weekday } from '@lfc/shared';
import { randomBytes } from 'node:crypto';
import { hashPassword } from '../src/common/password';

try {
  process.loadEnvFile?.();
} catch {
  /* env provided externally */
}
if (process.env.NODE_ENV === 'production') throw new Error('Dummy data is not allowed in production');

const prisma = new PrismaClient();
const D = 'dummy_';
const tagged = { startsWith: D };
const FROM = '2026-11-01';

// Seeded, so the same numbers come out every time.
let seed = 20261123;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const at = (date: string, h: number, m: number) => new Date(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`);

const NAMES = ['Aarav', 'Diya', 'Kiran', 'Meher', 'Rohan', 'Sneha', 'Imran', 'Lakshmi', 'Vikram', 'Pooja', 'Arjun', 'Nisha', 'Sameer', 'Divya', 'Harsha', 'Fatima', 'Naveen', 'Swathi', 'Joseph', 'Anjali', 'Teja', 'Ritu', 'Manoj', 'Kavya', 'Yusuf', 'Bhavana', 'Sai', 'Priya', 'Gopal', 'Deepa'];
const HOURS = [11, 12, 12, 13, 13, 13, 14, 16, 18, 19, 19, 20, 20, 20, 21, 21, 22];
const STAFF: [name: string, role: 'CASHIER' | 'CHEF' | 'STAFF', designation: string, rupees: number][][] = [
  [['Ramesh (demo)', 'CASHIER', 'Cashier', 16000], ['Salim (demo)', 'CHEF', 'Tandoor chef', 26000], ['Latha (demo)', 'STAFF', 'Server', 13000], ['Ganesh (demo)', 'STAFF', 'Helper', 11000]],
  [['Sunita (demo)', 'CASHIER', 'Cashier', 15000], ['Prakash (demo)', 'CHEF', 'Head chef', 24000], ['Asif (demo)', 'STAFF', 'Server', 12500]],
];
/** Second branch: own price (rupees) and one sold-out dish. */
const OWN_PRICES: Record<string, number> = { 'Paneer Tikka': 220, 'Butter Chicken': 340, 'Dal Makhani': 200, 'Masala Chai': 25, 'Veg Spring Roll': 150 };
const SOLD_OUT = 'Fresh Lime Soda';

async function add() {
  if (await prisma.auditLog.findUnique({ where: { id: `${D}log` } })) throw new Error('Dummy data is already there. Run dummy:remove first.');
  const branches = await prisma.branch.findMany({ where: { active: true }, orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }], take: 2 });
  if (branches.length < 2) throw new Error('Create a second branch first');
  const [main, second] = branches as [(typeof branches)[0], (typeof branches)[0]];
  const settings = await prisma.settings.findUniqueOrThrow({ where: { id: 1 } });
  const items = await prisma.menuItem.findMany({ where: { deletedAt: null, available: true } });
  const now = new Date();
  const today = toShopDate(now);
  const days = dateRange(FROM, today);
  const passwords = await Promise.all(['cashier123', 'cashier123'].map((p) => hashPassword(p)));

  await prisma.$transaction(
    async (tx) => {
      // Second branch prices (never touches a price the owner already set).
      const branchItems: string[] = [];
      for (const i of items) {
        const rupees = OWN_PRICES[i.name];
        if (rupees === undefined && i.name !== SOLD_OUT) continue;
        const r = await tx.branchMenuItem.createMany({ data: [{ branchId: second.id, menuItemId: i.id, pricePaise: rupees === undefined ? null : rupees * 100, available: i.name !== SOLD_OUT }], skipDuplicates: true });
        if (r.count) branchItems.push(i.id);
      }
      await tx.auditLog.create({ data: { id: `${D}log`, action: 'dummy.add', entity: 'Branch', entityId: second.id, data: { branchItems } } });

      const chicken = items.find((i) => i.name === 'Butter Chicken');
      if (chicken) await tx.offer.create({ data: { id: `${D}offer1`, name: 'Opening offer', type: 'PERCENT', value: 15, itemId: chicken.id, branchId: second.id } });
      const end = at('2026-12-31', 23, 59);
      const coupons = [
        { id: `${D}c1`, code: 'WELCOME10', type: 'PERCENT' as const, value: 10, maxDiscountPaise: 10000, minOrderPaise: 20000, branchId: null, perCustomerLimit: 1, endsAt: end },
        { id: `${D}c2`, code: 'MAIN50', type: 'FLAT' as const, value: 5000, maxDiscountPaise: null, minOrderPaise: 50000, branchId: main.id, perCustomerLimit: null, endsAt: end },
        { id: `${D}c3`, code: 'CHINNA20', type: 'PERCENT' as const, value: 20, maxDiscountPaise: 15000, minOrderPaise: 30000, branchId: second.id, perCustomerLimit: null, endsAt: end },
      ];
      for (const c of coupons) await tx.coupon.create({ data: c });

      // Demo phone numbers; nobody is opted in, so campaigns can never message them.
      const customers = NAMES.map((name, i) => ({ id: `${D}cust${i}`, phone: `60000000${String(i + 10)}`, name, consentAt: at(FROM, 10, 0), createdAt: at(pick(days), 10, 0), marketingOptIn: false }));
      const taken = new Set((await tx.customer.findMany({ where: { phone: { in: customers.map((c) => c.phone) } } })).map((c) => c.phone));
      const usable = customers.filter((c) => !taken.has(c.phone));
      await tx.customer.createMany({ data: usable });

      // Staff, cashier logins, attendance and leave.
      for (const [bi, team] of STAFF.entries()) {
        const b = branches[bi]!;
        for (const [si, [name, role, designation, rupees]] of team.entries()) {
          const id = `${D}emp${bi}_${si}`;
          const cashier = role === 'CASHIER';
          await tx.employee.create({
            data: { id, name, role, designation, branchId: b.id, phone: '', joinDate: FROM, monthlySalaryPaise: rupees * 100, username: cashier ? `cashier.${b.code.toLowerCase()}` : null, passwordHash: cashier ? passwords[bi]! : null },
          });
          const rows: Prisma.AttendanceCreateManyInput[] = days.map((date) => {
            const base = { id: `${id}_${date}`, employeeId: id, date, source: 'ADMIN' as const };
            const r = rnd();
            if (weekday(date) === 1 + si) return { ...base, status: 'WEEK_OFF' as const };
            if (r < 0.03) return { ...base, status: 'ABSENT' as const };
            if (r < 0.06) return { ...base, status: 'SICK_LEAVE' as const };
            const half = r < 0.1;
            const inAt = at(date, 10, int(0, 35));
            const outAt = at(date, half ? 14 : int(20, 22), int(0, 59));
            if (inAt > now) return { ...base, status: 'PRESENT' as const };
            return { ...base, status: half ? ('HALF_DAY' as const) : ('PRESENT' as const), checkInAt: inAt, checkOutAt: outAt > now ? null : outAt };
          });
          await tx.attendance.createMany({ data: rows });
        }
        await tx.leaveRequest.create({ data: { id: `${D}leave${bi}`, employeeId: `${D}emp${bi}_2`, type: 'CASUAL_LEAVE', fromDate: '2026-11-27', toDate: '2026-11-28', reason: 'Family function (demo)' } });
      }

      // Orders, oldest first so bill numbers follow the dates.
      const plan: { b: (typeof branches)[0]; when: Date; state: 'PAID' | 'REFUNDED' | 'UNPAID' }[] = [];
      for (const [bi, b] of branches.entries()) {
        for (const date of days) {
          const weekend = [0, 5, 6].includes(weekday(date));
          const n = (bi === 0 ? int(9, 13) : int(6, 9)) + (weekend ? int(3, 5) : 0);
          for (let k = 0; k < n; k++) {
            const when = at(date, pick(HOURS), int(0, 59));
            if (when > now) continue;
            plan.push({ b, when, state: rnd() < 0.03 ? 'REFUNDED' : 'PAID' });
          }
        }
        for (const ago of [12, 35]) plan.push({ b, when: new Date(now.getTime() - ago * 60_000), state: 'UNPAID' });
      }
      plan.sort((a, z) => a.when.getTime() - z.when.getTime());

      const offers = await tx.offer.findMany({ where: { active: true } });
      const own = new Map((await tx.branchMenuItem.findMany({ where: { branchId: second.id } })).map((o) => [o.menuItemId, o]));
      const usedOnce = new Set<string>();
      for (const [n, { b, when, state }] of plan.entries()) {
        const id = `${D}o${String(n).padStart(4, '0')}`;
        const cust = pick(usable);
        const menu = b.id === second.id ? items.filter((i) => own.get(i.id)?.available !== false).map((i) => ({ ...i, pricePaise: own.get(i.id)?.pricePaise ?? i.pricePaise })) : items;
        const chosen = new Map(Array.from({ length: int(1, 4) }, () => pick(menu)).map((i) => [i.id, i]));
        const input = {
          items: [...chosen.values()].map((i) => ({ menuItemId: i.id, categoryId: i.categoryId, name: i.name, unitPricePaise: i.pricePaise, qty: i.pricePaise <= 8000 ? int(1, 4) : int(1, 2) })),
          offers: offers.filter((o) => !o.branchId || o.branchId === b.id),
          now: when,
          billType: b.gstEnabled ? ('GST' as const) : ('NON_GST' as const),
          gstEnabled: b.gstEnabled,
          gstRateBp: settings.gstRateBp,
        };
        let bill = computeBill(input);
        const c = rnd() < 0.15 ? pick(coupons.filter((x) => (!x.branchId || x.branchId === b.id) && x.minOrderPaise <= bill.taxablePaise && (x.perCustomerLimit === null || !usedOnce.has(cust.id)))) : undefined;
        if (c) {
          bill = computeBill({ ...input, coupon: c });
          if (c.perCustomerLimit !== null) usedOnce.add(cust.id);
        }
        const paidAt = new Date(Math.min(when.getTime() + int(1, 4) * 60_000, now.getTime()));
        const refundedAt = new Date(Math.min(paidAt.getTime() + 20 * 60_000, now.getTime()));
        const settled = state !== 'UNPAID';
        const refunded = state === 'REFUNDED';
        await tx.order.create({
          data: {
            id, idempotencyKey: id, branchId: b.id, customerId: cust.id, customerName: cust.name, type: rnd() < 0.6 ? 'DINE_IN' : 'TAKEAWAY',
            status: refunded ? 'CANCELLED' : settled ? 'COMPLETED' : 'PLACED', paymentStatus: state, billType: bill.billType,
            note: rnd() < 0.08 ? pick(['Less spicy', 'Extra chutney', 'No onion']) : null,
            subtotalPaise: bill.subtotalPaise, discountPaise: bill.discountPaise, couponId: c?.id ?? null, couponCode: c?.code ?? null, couponDiscountPaise: bill.couponDiscountPaise,
            taxablePaise: bill.taxablePaise, gstRateBp: bill.gstRateBp, cgstPaise: bill.cgstPaise, sgstPaise: bill.sgstPaise, totalPaise: bill.totalPaise,
            billToken: randomBytes(18).toString('base64url'), createdAt: when,
            // printedAt is set so the shop printer never prints dummy orders.
            ...(settled ? { paidAt, printedAt: paidAt, completedAt: paidAt } : {}),
            ...(refunded ? { refundedAt, cancelledAt: refundedAt, cancelReason: pick(['Item not available', 'Long wait', 'Wrong order']) } : {}),
            items: { create: bill.lines.map((l, x) => ({ id: `${id}_${x}`, menuItemId: l.menuItemId, name: l.name, unitPricePaise: l.unitPricePaise, qty: l.qty, discountPaise: l.lineDiscountPaise, offerId: l.offerId, lineTotalPaise: l.lineTotalPaise })) },
            events: { create: { to: 'PLACED', createdAt: when } },
            ...(settled ? { payments: { create: { id: `${id}_p`, provider: 'dummy', providerRef: id, method: pick(['ONLINE', 'ONLINE', 'UPI', 'CASH', 'CARD'] as const), amountPaise: bill.totalPaise, createdAt: paidAt } } } : {}),
          },
        });
        if (settled) {
          const fy = financialYear(paidAt);
          const counter = await tx.invoiceCounter.upsert({
            where: { branchId_billType_fy: { branchId: b.id, billType: bill.billType, fy } },
            create: { branchId: b.id, billType: bill.billType, fy, next: 2 },
            update: { next: { increment: 1 } },
          });
          const seq = counter.next - 1;
          await tx.invoice.create({ data: { id: `${id}_i`, orderId: id, branchId: b.id, billType: bill.billType, fy, seq, number: formatInvoiceNumber(bill.billType, fy, seq, b.code), issuedAt: paidAt } });
        }
      }
      console.log(`Added ${plan.length} orders, ${usable.length} customers, ${STAFF.flat().length} employees to ${main.name} and ${second.name}.`);
    },
    { timeout: 120_000 },
  );
}

async function remove() {
  const log = await prisma.auditLog.findUnique({ where: { id: `${D}log` } });
  if (!log) return console.log('No dummy data found.');
  const paid = await prisma.payslip.findFirst({ where: { employeeId: tagged, run: { status: 'LOCKED' } } });
  if (paid) throw new Error('A locked payroll includes demo employees. Unlock it first.');
  await prisma.$transaction(
    async (tx) => {
      await tx.payment.deleteMany({ where: { orderId: tagged } });
      await tx.invoice.deleteMany({ where: { orderId: tagged } });
      await tx.order.deleteMany({ where: { id: tagged } });
      await tx.offer.deleteMany({ where: { id: tagged } });
      await tx.coupon.deleteMany({ where: { id: tagged } });
      await tx.payslip.deleteMany({ where: { employeeId: tagged } });
      await tx.attendance.deleteMany({ where: { employeeId: tagged } });
      await tx.compOffCredit.deleteMany({ where: { employeeId: tagged } });
      await tx.leaveRequest.deleteMany({ where: { employeeId: tagged } });
      await tx.employee.deleteMany({ where: { id: tagged } });
      await tx.campaignRecipient.deleteMany({ where: { customerId: tagged } });
      // A demo customer used for a real order stays.
      await tx.customer.deleteMany({ where: { id: tagged, orders: { none: {} } } });
      await tx.branchMenuItem.deleteMany({ where: { branchId: log.entityId!, menuItemId: { in: (log.data as { branchItems: string[] }).branchItems } } });
      // Bill numbers continue from the last real bill.
      for (const c of await tx.invoiceCounter.findMany()) {
        const last = await tx.invoice.aggregate({ where: { branchId: c.branchId, billType: c.billType, fy: c.fy }, _max: { seq: true } });
        await tx.invoiceCounter.update({ where: { branchId_billType_fy: { branchId: c.branchId, billType: c.billType, fy: c.fy } }, data: { next: (last._max.seq ?? 0) + 1 } });
      }
      await tx.auditLog.delete({ where: { id: `${D}log` } });
    },
    { timeout: 60_000 },
  );
  console.log('Dummy data removed.');
}

(process.argv[2] === 'remove' ? remove() : add())
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
