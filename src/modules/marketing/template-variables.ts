import {
  formatINR,
  toWaId,
  WHATSAPP_TEMPLATE_FIELDS,
  type TemplateInfo,
  type TemplateMappingConfig,
  type TemplatePlaceholderMapping,
  type TemplateVariableFieldKey,
} from '../../shared';
import { config } from '../../config';

export interface TemplateVariableContext {
  otpCode?: string | null;
  shop?: {
    shopName: string;
    address: string;
    phone: string;
    gstin?: string | null;
    fssaiNo?: string | null;
    sacCode: string;
  } | null;
  branch?: {
    id: string;
    code: string;
    name: string;
    address: string;
    phone: string;
    gstin?: string | null;
    fssaiNo?: string | null;
    isMain: boolean;
  } | null;
  customer?: {
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    gstin?: string | null;
  } | null;
  order?: {
    id: string;
    orderNo: number;
    type: string;
    status: string;
    paymentStatus?: string;
    billType: string;
    customerName?: string | null;
    customerGstin?: string | null;
    note?: string | null;
    tableLabel?: string | null;
    subtotalPaise: number;
    discountPaise: number;
    couponCode?: string | null;
    couponDiscountPaise: number;
    taxablePaise: number;
    gstRateBp: number;
    cgstPaise: number;
    sgstPaise: number;
    totalPaise: number;
    billToken: string;
    createdAt?: Date | string | null;
    paidAt?: Date | string | null;
    items?: { name: string; qty: number }[];
  } | null;
  invoice?: {
    number: string;
  } | null;
  payment?: {
    method?: string | null;
    provider?: string | null;
    amountPaise?: number | null;
  } | null;
  customerOrigin?: string;
}

function formatIstDateTime(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const d = typeof v === 'string' ? new Date(v) : v;
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(d);
}

function paymentChannelLabel(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const p = provider.trim().toLowerCase();
  if (!p) return null;
  return p === 'counter' ? 'Counter' : 'Online';
}

function formatOrderType(t: string | undefined): string | null {
  if (!t) return null;
  return t === 'DINE_IN' ? 'Dine-in' : t === 'TAKEAWAY' ? 'Takeaway' : t;
}

export type TemplateVariableResolver = (ctx: TemplateVariableContext, fallback?: string) => string | null | undefined;

/**
 * Extensible resolver registry keyed by `TemplateVariableFieldKey`.
 * Adding a new Lakhan field only requires adding its metadata in `shared/marketing.ts`
 * and its resolver here — template-sending logic does not need to change.
 */
export const TEMPLATE_VARIABLE_RESOLVERS: Record<TemplateVariableFieldKey, TemplateVariableResolver> = {
  // OTP
  'otp.code': (ctx) => ctx.otpCode,

  // Customer
  'customer.name': (ctx) => ctx.order?.customerName?.trim() || ctx.customer?.name?.trim() || 'Customer',
  'customer.phone': (ctx) => ctx.customer?.phone,
  'customer.waId': (ctx) => (ctx.customer?.phone ? toWaId(ctx.customer.phone) : null),
  'customer.email': (ctx) => ctx.customer?.email,
  'customer.gstin': (ctx) => ctx.order?.customerGstin ?? ctx.customer?.gstin,

  // Order
  'order.no': (ctx) => (ctx.order ? `#${ctx.order.orderNo}` : null),
  'order.number': (ctx) => (ctx.order ? String(ctx.order.orderNo) : null),
  'order.id': (ctx) => ctx.order?.id,
  'order.type': (ctx) => formatOrderType(ctx.order?.type),
  'order.status': (ctx) => ctx.order?.status,
  'order.tableLabel': (ctx) => ctx.order?.tableLabel,
  'order.note': (ctx) => ctx.order?.note,
  'order.createdAt': (ctx) => formatIstDateTime(ctx.order?.createdAt),
  'order.billUrl': (ctx) => {
    if (!ctx.order?.billToken) return null;
    const origin = (ctx.customerOrigin ?? config.CUSTOMER_ORIGIN).replace(/\/+$/, '');
    return `${origin}/bill/${ctx.order.billToken}`;
  },
  'order.billToken': (ctx) => ctx.order?.billToken,

  // Items
  'items.summary': (ctx) => {
    const items = ctx.order?.items;
    if (!items?.length) return null;
    return items.map((i) => `${i.qty}x ${i.name}`).join(', ');
  },
  'items.count': (ctx) => {
    const items = ctx.order?.items;
    if (!items) return null;
    return String(items.reduce((sum, i) => sum + i.qty, 0));
  },
  'items.lineCount': (ctx) => (ctx.order?.items ? String(ctx.order.items.length) : null),

  // Branch
  'branch.name': (ctx) => ctx.branch?.name,
  'branch.code': (ctx) => ctx.branch?.code,
  'branch.address': (ctx) => (ctx.branch?.isMain ? ctx.shop?.address : ctx.branch?.address) || ctx.shop?.address,
  'branch.phone': (ctx) => (ctx.branch?.isMain ? ctx.shop?.phone : ctx.branch?.phone) || ctx.shop?.phone,
  'branch.gstin': (ctx) => (ctx.branch?.isMain ? ctx.shop?.gstin : ctx.branch?.gstin ?? ctx.shop?.gstin),
  'branch.fssaiNo': (ctx) => (ctx.branch?.isMain ? ctx.shop?.fssaiNo : ctx.branch?.fssaiNo),

  // Shop
  'shop.name': (ctx) => ctx.shop?.shopName ?? 'Lakhan Food Corner',
  'shop.address': (ctx) => ctx.shop?.address,
  'shop.phone': (ctx) => ctx.shop?.phone,

  // Payment
  'payment.status': (ctx) => ctx.order?.paymentStatus,
  'payment.method': (ctx) => ctx.payment?.method,
  'payment.channel': (ctx) => paymentChannelLabel(ctx.payment?.provider),
  'payment.amount': (ctx) => {
    const paise = ctx.payment?.amountPaise ?? ctx.order?.totalPaise;
    return paise !== undefined && paise !== null ? formatINR(paise) : null;
  },
  'payment.paidAt': (ctx) => formatIstDateTime(ctx.order?.paidAt),

  // GST & Invoice
  'gst.invoiceNumber': (ctx) => ctx.invoice?.number,
  'gst.billType': (ctx) => ctx.order?.billType,
  'gst.ratePercent': (ctx) => {
    if (ctx.order?.gstRateBp === undefined || ctx.order?.gstRateBp === null) return null;
    const pct = ctx.order.gstRateBp / 100;
    return `${Number.isInteger(pct) ? pct : pct.toFixed(2)}%`;
  },
  'gst.taxableAmount': (ctx) => (ctx.order ? formatINR(ctx.order.taxablePaise) : null),
  'gst.cgstAmount': (ctx) => (ctx.order ? formatINR(ctx.order.cgstPaise) : null),
  'gst.sgstAmount': (ctx) => (ctx.order ? formatINR(ctx.order.sgstPaise) : null),
  'gst.totalTaxAmount': (ctx) => (ctx.order ? formatINR(ctx.order.cgstPaise + ctx.order.sgstPaise) : null),
  'gst.sacCode': (ctx) => ctx.shop?.sacCode,

  // Totals & Discounts
  'totals.subtotal': (ctx) => (ctx.order ? formatINR(ctx.order.subtotalPaise) : null),
  'totals.discount': (ctx) => (ctx.order ? formatINR(ctx.order.discountPaise) : null),
  'totals.couponCode': (ctx) => ctx.order?.couponCode,
  'totals.couponDiscount': (ctx) => (ctx.order ? formatINR(ctx.order.couponDiscountPaise) : null),
  'totals.total': (ctx) => (ctx.order ? formatINR(ctx.order.totalPaise) : null),
  'totals.totalPaise': (ctx) => (ctx.order ? String(ctx.order.totalPaise) : null),

  // Static
  'static.text': (_ctx, fallback) => fallback,
};

/** Resolve a single placeholder mapping to a non-empty WhatsApp parameter string. */
export function resolvePlaceholderValue(mapping: TemplatePlaceholderMapping, ctx: TemplateVariableContext): string {
  const resolver = TEMPLATE_VARIABLE_RESOLVERS[mapping.field];
  const raw = resolver ? resolver(ctx, mapping.fallback) : undefined;
  const trimmed = raw !== undefined && raw !== null ? String(raw).trim() : '';
  if (trimmed) return trimmed;
  const fb = mapping.fallback?.trim() ?? '';
  return fb || '-';
}

/** Resolve body, button, and headerImageUrl parameters from a saved TemplateMappingConfig. */
export function resolveTemplateMapping(
  mapping: TemplateMappingConfig,
  ctx: TemplateVariableContext,
  opts?: { bodyPlaceholders?: number[]; defaultHeaderImageUrl?: string | null },
): {
  bodyParams: string[];
  buttonParams?: string[];
  headerImageUrl?: string;
} {
  const sortedBody = [...(mapping.body ?? [])].sort((a, b) => a.index - b.index);
  const bodyByIndex = new Map(sortedBody.map((m) => [m.index, m]));
  const bodyParams = opts?.bodyPlaceholders?.length
    ? opts.bodyPlaceholders.map((idx) => {
        const m = bodyByIndex.get(idx);
        return m ? resolvePlaceholderValue(m, ctx) : '-';
      })
    : sortedBody.map((m) => resolvePlaceholderValue(m, ctx));

  const sortedButtons = [...(mapping.buttons ?? [])].sort((a, b) => a.index - b.index);
  const buttonParams = sortedButtons.length ? sortedButtons.map((m) => resolvePlaceholderValue(m, ctx)) : undefined;

  const headerImageUrl = mapping.headerImageUrl?.trim() || opts?.defaultHeaderImageUrl?.trim() || undefined;

  return {
    bodyParams,
    ...(buttonParams ? { buttonParams } : {}),
    ...(headerImageUrl ? { headerImageUrl } : {}),
  };
}

/** Extract sorted unique numeric placeholders (e.g. [1, 2, 3]) from a template body string. */
export function extractBodyPlaceholders(body: string): number[] {
  const nums = new Set<number>();
  for (const m of body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  return [...nums].sort((a, b) => a - b);
}

/**
 * Validate a template's body, header, and button mappings against Lead's documented API:
 * - Body: `variables: string[]` must match every {{n}} placeholder in order; static.text must be non-empty.
 * - Header: `headerImageUrl` is required for IMAGE headers; dynamic TEXT/DOCUMENT/VIDEO headers are not supported by Lead's documented API.
 * - Buttons: `buttonParams: string[]` must map every dynamic button parameter (if present).
 */
export function validateTemplateMappingAgainstLead(
  tpl: TemplateInfo,
  mapping: TemplateMappingConfig | null | undefined,
  opts: { kind: 'otp' | 'receipt'; defaultHeaderImageUrl?: string | null },
): string[] {
  const errors: string[] = [];
  const placeholders = tpl.bodyPlaceholders?.length
    ? tpl.bodyPlaceholders
    : Array.from({ length: tpl.variableCount }, (_, i) => i + 1);

  const headerType = tpl.headerType ?? (tpl.hasImageHeader ? 'IMAGE' : 'NONE');
  if (headerType === 'TEXT' && tpl.headerHasVariable) {
    errors.push('Lead’s documented API does not support dynamic variables in TEXT headers.');
  }
  if (headerType === 'DOCUMENT' || headerType === 'VIDEO') {
    errors.push(`Lead’s documented API does not support ${headerType} headers (only NONE, static TEXT, or IMAGE with headerImageUrl).`);
  }

  if (!mapping) {
    // Allow legacy unmapped templates only when no extra parameters beyond legacy defaults are required,
    // or if the caller only selected the template without submitting a mapping object.
    if (headerType === 'IMAGE' && !opts.defaultHeaderImageUrl) {
      errors.push('Image header template requires a public https:// headerImageUrl.');
    }
    return errors;
  }

  const allowedKeys = new Set(WHATSAPP_TEMPLATE_FIELDS.filter((f) => (f.scopes as readonly string[]).includes(opts.kind)).map((f) => f.key));
  const bodyByIndex = new Map(mapping.body.map((m) => [m.index, m]));

  for (const idx of placeholders) {
    const m = bodyByIndex.get(idx);
    if (!m) {
      errors.push(`Body placeholder {{${idx}}} must be mapped to a Lakhan field.`);
      continue;
    }
    if (!allowedKeys.has(m.field)) {
      errors.push(`Field "${m.field}" is not available for ${opts.kind.toUpperCase()} templates.`);
    }
    if (m.field === 'static.text' && !m.fallback?.trim()) {
      errors.push(`Body placeholder {{${idx}}} uses static text and cannot be empty.`);
    }
  }

  if (headerType === 'IMAGE') {
    const url = mapping.headerImageUrl?.trim() || opts.defaultHeaderImageUrl?.trim() || '';
    if (!url) {
      errors.push('Image header template requires a public https:// headerImageUrl.');
    } else {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          errors.push('Header image URL must use https:// (or http://).');
        }
      } catch {
        errors.push('Header image URL is not a valid URL.');
      }
    }
  }

  const buttonParamCount = tpl.buttonParamCount ?? 0;
  if (buttonParamCount > 0) {
    const buttonsByIndex = new Map((mapping.buttons ?? []).map((b) => [b.index, b]));
    for (let i = 0; i < buttonParamCount; i++) {
      const bm = buttonsByIndex.get(i);
      if (!bm) {
        errors.push(`Button parameter #${i + 1} must be mapped.`);
        continue;
      }
      if (!allowedKeys.has(bm.field)) {
        errors.push(`Field "${bm.field}" is not available for ${opts.kind.toUpperCase()} button parameters.`);
      }
      if (bm.field === 'static.text' && !bm.fallback?.trim()) {
        errors.push(`Button parameter #${i + 1} uses static text and cannot be empty.`);
      }
    }
  }

  return errors;
}
