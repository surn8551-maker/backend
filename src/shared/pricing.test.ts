import { describe, expect, it } from 'vitest';
import { bestOffer, computeBill, couponDiscount, formatInvoiceNumber, type OfferRule } from './pricing';
import { financialYear, toShopDate } from './dates';
import { csvCell } from './csv';
import { phoneSchema, gstinSchema, offerSchema } from './schemas';

const now = new Date('2026-11-20T08:00:00Z');
const offer = (o: Partial<OfferRule>): OfferRule => ({
  id: 'o1',
  name: 'Offer',
  type: 'PERCENT',
  value: 10,
  itemId: null,
  categoryId: null,
  active: true,
  startsAt: null,
  endsAt: null,
  ...o,
});
const item = { menuItemId: 'i1', categoryId: 'c1', name: 'Paneer Tikka', unitPricePaise: 25000, qty: 2 };

describe('computeBill', () => {
  it('adds CGST+SGST at half rate each on a GST bill', () => {
    const b = computeBill({ items: [item], offers: [], now, billType: 'GST', gstEnabled: true, gstRateBp: 500 });
    expect(b.subtotalPaise).toBe(50000);
    expect(b.cgstPaise).toBe(1250);
    expect(b.sgstPaise).toBe(1250);
    expect(b.totalPaise).toBe(52500);
    expect(b.billType).toBe('GST');
  });

  it('applies no tax on a NON_GST bill', () => {
    const b = computeBill({ items: [item], offers: [], now, billType: 'NON_GST', gstEnabled: true, gstRateBp: 500 });
    expect(b.totalPaise).toBe(50000);
    expect(b.gstRateBp).toBe(0);
    expect(b.billType).toBe('NON_GST');
  });

  it('downgrades to NON_GST when the shop has GST disabled', () => {
    const b = computeBill({ items: [item], offers: [], now, billType: 'GST', gstEnabled: false, gstRateBp: 500 });
    expect(b.billType).toBe('NON_GST');
    expect(b.cgstPaise).toBe(0);
  });

  it('taxes the post-discount value and rounds each half to the paisa', () => {
    const b = computeBill({
      items: [{ ...item, unitPricePaise: 9999, qty: 1 }],
      offers: [offer({ itemId: 'i1', value: 10 })],
      now,
      billType: 'GST',
      gstEnabled: true,
      gstRateBp: 500,
    });
    expect(b.discountPaise).toBe(1000);
    expect(b.taxablePaise).toBe(8999);
    expect(b.cgstPaise).toBe(225); // 8999 * 2.5% = 224.975
    expect(b.totalPaise).toBe(8999 + 450);
  });
});

describe('bestOffer', () => {
  it('picks the largest live offer and never exceeds the price', () => {
    const best = bestOffer(item, [
      offer({ id: 'a', categoryId: 'c1', value: 10 }),
      offer({ id: 'b', itemId: 'i1', type: 'FLAT', value: 99999 }),
    ], now);
    expect(best?.offer.id).toBe('b');
    expect(best?.discountPerUnitPaise).toBe(25000);
  });

  it('ignores inactive, future and expired offers', () => {
    expect(
      bestOffer(item, [
        offer({ itemId: 'i1', active: false }),
        offer({ itemId: 'i1', startsAt: '2027-01-01T00:00:00Z' }),
        offer({ itemId: 'i1', endsAt: '2026-01-01T00:00:00Z' }),
      ], now),
    ).toBeNull();
  });
});

describe('invoice numbering & dates', () => {
  it('uses the Indian financial year in IST', () => {
    expect(financialYear(new Date('2026-03-31T18:29:00Z'))).toBe('2025-26'); // 23:59 IST 31 Mar
    expect(financialYear(new Date('2026-03-31T18:31:00Z'))).toBe('2026-27'); // 00:01 IST 1 Apr
    expect(toShopDate(new Date('2026-11-19T20:00:00Z'))).toBe('2026-11-20');
  });
  it('formats separate series', () => {
    expect(formatInvoiceNumber('GST', '2026-27', 42)).toBe('LFC/2627/000042');
    expect(formatInvoiceNumber('NON_GST', '2026-27', 7)).toBe('LFCN/2627/000007');
    expect(formatInvoiceNumber('NON_GST', '2026-27', 7, 'HYD')).toBe('HYDN/2627/000007');
    expect(formatInvoiceNumber('GST', '2099-00', 1)).toBe('LFC/9900/000001');
  });
});

describe('coupons', () => {
  it('caps the discount and leaves at least ₹1', () => {
    expect(couponDiscount({ type: 'PERCENT', value: 20, maxDiscountPaise: null }, 50000)).toBe(10000);
    expect(couponDiscount({ type: 'PERCENT', value: 20, maxDiscountPaise: 5000 }, 50000)).toBe(5000);
    expect(couponDiscount({ type: 'FLAT', value: 99999, maxDiscountPaise: null }, 5000)).toBe(4900);
    expect(couponDiscount({ type: 'FLAT', value: 500, maxDiscountPaise: null }, 50)).toBe(0);
  });
  it('discounts only the chosen dishes or category, split per line', () => {
    const bill = (coupon: object) => computeBill({
      items: [
        { menuItemId: 'i1', categoryId: 'c1', name: 'A', unitPricePaise: 10000, qty: 1 },
        { menuItemId: 'i2', categoryId: 'c1', name: 'B', unitPricePaise: 20000, qty: 1 },
        { menuItemId: 'i3', categoryId: 'c2', name: 'C', unitPricePaise: 5000, qty: 1 },
      ],
      offers: [], now, billType: 'GST', gstEnabled: false, gstRateBp: 0, coupon: { type: 'PERCENT', value: 10, maxDiscountPaise: null, ...coupon },
    });
    const parts = (c: object) => bill(c).lines.map((l) => l.couponDiscountPaise);
    expect(parts({ itemIds: ['i2'] })).toEqual([0, 2000, 0]);
    expect(parts({ categoryIds: ['c1'] })).toEqual([1000, 2000, 0]);
    expect(parts({ itemIds: ['i3'], categoryIds: ['c1'] })).toEqual([1000, 2000, 500]);
    expect(parts({})).toEqual([0, 0, 0]);
    expect(bill({}).couponDiscountPaise).toBe(3500);
    expect(bill({ itemIds: ['zz'] }).couponDiscountPaise).toBe(0);
    const flat = bill({ type: 'FLAT', value: 99999, itemIds: ['i3'] });
    expect(flat.couponDiscountPaise).toBe(5000);
    const odd = bill({ type: 'FLAT', value: 1001, categoryIds: ['c1'] });
    expect(odd.lines.reduce((s, l) => s + l.couponDiscountPaise, 0)).toBe(1001);
  });
  it('is applied after offers and before GST', () => {
    const b = computeBill({
      items: [{ menuItemId: 'i1', categoryId: 'c1', name: 'A', unitPricePaise: 10000, qty: 2 }],
      offers: [offer({ itemId: 'i1', value: 10 })], now, billType: 'GST', gstEnabled: true, gstRateBp: 500,
      coupon: { type: 'FLAT', value: 3000, maxDiscountPaise: null },
    });
    expect(b.discountPaise).toBe(5000);
    expect(b.couponDiscountPaise).toBe(3000);
    expect(b.taxablePaise).toBe(15000);
    expect(b.totalPaise).toBe(15750);
  });
});

describe('validation & csv', () => {
  it('normalises Indian phone numbers', () => {
    expect(phoneSchema.parse('+91 98765 43210')).toBe('9876543210');
    expect(phoneSchema.safeParse('12345').success).toBe(false);
  });
  it('validates GSTIN format', () => {
    expect(gstinSchema.parse('27aapfu0939f1zv')).toBe('27AAPFU0939F1ZV');
    expect(gstinSchema.safeParse('27AAPFU0939F1Z').success).toBe(false);
  });
  it('requires exactly one offer target', () => {
    expect(offerSchema.safeParse({ name: 'x', type: 'PERCENT', value: 10 }).success).toBe(false);
    expect(offerSchema.safeParse({ name: 'x', type: 'PERCENT', value: 110, itemId: 'a' }).success).toBe(false);
  });
  it('neutralises spreadsheet formulas', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('Ravi')).toBe('Ravi');
    expect(csvCell('-2000.00')).toBe('-2000.00');
    expect(csvCell('-1+cmd')).toBe(`'-1+cmd`);
  });
});

describe('serving size variants', () => {
  it('prices multiple variants of the same menu item independently with offers and GST', () => {
    const b = computeBill({
      items: [
        { menuItemId: 'chicken-lollipop', variantId: 'v3', variantLabel: '3 pcs', categoryId: 'c1', name: 'Chicken Lollipop', unitPricePaise: 20000, qty: 1 },
        { menuItemId: 'chicken-lollipop', variantId: 'v6', variantLabel: '6 pcs', categoryId: 'c1', name: 'Chicken Lollipop', unitPricePaise: 30000, qty: 2 },
      ],
      offers: [offer({ itemId: 'chicken-lollipop', value: 10 })],
      now,
      billType: 'GST',
      gstEnabled: true,
      gstRateBp: 500,
    });
    expect(b.lines).toHaveLength(2);
    expect(b.lines[0]?.variantLabel).toBe('3 pcs');
    expect(b.lines[1]?.variantLabel).toBe('6 pcs');
    expect(b.subtotalPaise).toBe(80000);
    expect(b.discountPaise).toBe(8000);
    expect(b.taxablePaise).toBe(72000);
    expect(b.cgstPaise).toBe(1800);
    expect(b.sgstPaise).toBe(1800);
    expect(b.totalPaise).toBe(75600);
  });
});
