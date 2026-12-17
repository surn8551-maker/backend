import type { BillType, OfferType } from './enums';

export interface PricingItemInput {
  menuItemId: string;
  variantId?: string | null;
  variantLabel?: string | null;
  categoryId: string;
  name: string;
  unitPricePaise: number;
  qty: number;
}

export interface OfferRule {
  id: string;
  name: string;
  type: OfferType;
  /** PERCENT: 1–100. FLAT: paise off per unit. */
  value: number;
  itemId: string | null;
  categoryId: string | null;
  active: boolean;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
}

export interface BillLine {
  menuItemId: string;
  variantId: string | null;
  variantLabel: string | null;
  name: string;
  qty: number;
  unitPricePaise: number;
  discountPerUnitPaise: number;
  offerId: string | null;
  offerName: string | null;
  lineSubtotalPaise: number;
  lineDiscountPaise: number;
  /** After offers, before any coupon. */
  lineTotalPaise: number;
  /** Share of an item-level coupon; 0 when the coupon covers the whole order. */
  couponDiscountPaise: number;
}

export interface BillTotals {
  couponDiscountPaise: number;
  lines: BillLine[];
  subtotalPaise: number;
  discountPaise: number;
  taxablePaise: number;
  /** Rate actually applied (0 for NON_GST bills). Basis points. */
  gstRateBp: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  billType: BillType;
}

function isOfferLive(o: OfferRule, now: Date): boolean {
  if (!o.active) return false;
  if (o.startsAt && new Date(o.startsAt) > now) return false;
  if (o.endsAt && new Date(o.endsAt) < now) return false;
  return true;
}

/** Per-unit discount of one offer for one item, never more than the unit price. */
export function offerDiscountPerUnit(offer: OfferRule, unitPricePaise: number): number {
  const raw =
    offer.type === 'PERCENT'
      ? Math.round((unitPricePaise * Math.min(Math.max(offer.value, 0), 100)) / 100)
      : Math.max(offer.value, 0);
  return Math.min(raw, unitPricePaise);
}

/** Best (largest) live offer for an item; item-specific and category offers both qualify. Offers do not stack. */
export function bestOffer(
  item: Pick<PricingItemInput, 'menuItemId' | 'categoryId' | 'unitPricePaise'>,
  offers: readonly OfferRule[],
  now: Date,
): { offer: OfferRule; discountPerUnitPaise: number } | null {
  let best: { offer: OfferRule; discountPerUnitPaise: number } | null = null;
  for (const o of offers) {
    if (!isOfferLive(o, now)) continue;
    const applies =
      (o.itemId !== null && o.itemId === item.menuItemId) ||
      (o.categoryId !== null && o.categoryId === item.categoryId);
    if (!applies) continue;
    const d = offerDiscountPerUnit(o, item.unitPricePaise);
    if (!best || d > best.discountPerUnitPaise) best = { offer: o, discountPerUnitPaise: d };
  }
  return best;
}

export interface ComputeBillInput {
  items: readonly PricingItemInput[];
  offers: readonly OfferRule[];
  now: Date;
  billType: BillType;
  gstEnabled: boolean;
  gstRateBp: number;
  coupon?: CouponRule | null;
}

export interface CouponRule {
  type: OfferType;
  value: number;
  maxDiscountPaise: number | null;
  /** Both empty = whole order. */
  itemIds?: readonly string[];
  categoryIds?: readonly string[];
}

export const isItemCoupon = (c: CouponRule): boolean => Boolean(c.itemIds?.length || c.categoryIds?.length);

export const couponCovers = (c: CouponRule, item: { menuItemId: string; categoryId: string }): boolean =>
  !isItemCoupon(c) || Boolean(c.itemIds?.includes(item.menuItemId) || c.categoryIds?.includes(item.categoryId));

/** Splits an amount over weights, to the paisa, never giving a line more than its weight. */
function split(amount: number, weights: number[]): number[] {
  let left = amount;
  let weightLeft = weights.reduce((s, w) => s + w, 0);
  return weights.map((w) => {
    const part = weightLeft ? Math.round((left * w) / weightLeft) : 0;
    left -= part;
    weightLeft -= w;
    return part;
  });
}

/** Coupon discount on the covered amount (after offers). Always leaves at least ₹1 of the order to pay. */
export function couponDiscount(c: CouponRule, amountPaise: number, orderPaise = amountPaise): number {
  const raw = c.type === 'PERCENT' ? Math.round((amountPaise * c.value) / 100) : c.value;
  return Math.max(0, Math.min(raw, c.maxDiscountPaise ?? Infinity, amountPaise, orderPaise - 100));
}

/**
 * Menu prices are exclusive of GST. For a GST bill, CGST and SGST are each half of the rate
 * applied to the post-discount taxable value (intra-state supply), rounded to the paisa.
 */
export function computeBill(input: ComputeBillInput): BillTotals {
  const applyGst = input.gstEnabled && input.billType === 'GST' && input.gstRateBp > 0;
  const lines: BillLine[] = input.items.map((it) => {
    const best = bestOffer(it, input.offers, input.now);
    const dpu = best?.discountPerUnitPaise ?? 0;
    const lineSubtotal = it.unitPricePaise * it.qty;
    const lineDiscount = dpu * it.qty;
    return {
      menuItemId: it.menuItemId,
      variantId: it.variantId ?? null,
      variantLabel: it.variantLabel ?? null,
      name: it.name,
      qty: it.qty,
      unitPricePaise: it.unitPricePaise,
      discountPerUnitPaise: dpu,
      offerId: best?.offer.id ?? null,
      offerName: best?.offer.name ?? null,
      lineSubtotalPaise: lineSubtotal,
      lineDiscountPaise: lineDiscount,
      lineTotalPaise: lineSubtotal - lineDiscount,
      couponDiscountPaise: 0,
    };
  });
  const subtotal = lines.reduce((s, l) => s + l.lineSubtotalPaise, 0);
  const offers = lines.reduce((s, l) => s + l.lineDiscountPaise, 0);
  let coupon = 0;
  if (input.coupon) {
    const c = input.coupon;
    const weights = lines.map((l, i) => (couponCovers(c, input.items[i]!) ? l.lineTotalPaise : 0));
    coupon = couponDiscount(c, weights.reduce((s, w) => s + w, 0), subtotal - offers);
    if (isItemCoupon(c)) split(coupon, weights).forEach((p, i) => (lines[i]!.couponDiscountPaise = p));
  }
  const discount = offers + coupon;
  const taxable = subtotal - discount;
  const rate = applyGst ? input.gstRateBp : 0;
  const halfTax = applyGst ? Math.round((taxable * rate) / 20000) : 0;
  return {
    lines,
    subtotalPaise: subtotal,
    discountPaise: discount,
    couponDiscountPaise: coupon,
    taxablePaise: taxable,
    gstRateBp: rate,
    cgstPaise: halfTax,
    sgstPaise: halfTax,
    totalPaise: taxable + 2 * halfTax,
    billType: applyGst ? 'GST' : 'NON_GST',
  };
}

/**
 * Bill number, e.g. LFC/2627/000042 (GST) or LFCN/2627/000007 (non-GST).
 * Branch codes are always 3 characters, so series never collide and numbers fit GST's 16-character limit.
 * Separate gap-free series per branch, bill type and financial year ('2026-27' → '2627').
 */
export function formatInvoiceNumber(billType: BillType, fy: string, seq: number, branchCode = 'LFC'): string {
  const fyShort = fy.replace(/^\d{2}(\d{2})-(\d{2})$/, '$1$2');
  return `${branchCode}${billType === 'GST' ? '' : 'N'}/${fyShort}/${String(seq).padStart(6, '0')}`;
}
