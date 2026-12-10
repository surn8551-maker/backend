import { z } from 'zod';
import { ORDER_TYPES } from './enums';

/**
 * WhatsApp marketing contracts: connection settings, audiences, campaigns and the inbound
 * Integration API used by the in-house WhatsApp marketing tool.
 */

export const MESSAGING_PROVIDERS = ['NONE', 'INHOUSE', 'META_CLOUD'] as const;
export type MessagingProvider = (typeof MESSAGING_PROVIDERS)[number];

export const CAMPAIGN_STATUSES = ['DRAFT', 'SCHEDULED', 'SENDING', 'PAUSED', 'COMPLETED', 'CANCELLED'] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const RECIPIENT_STATUSES = ['PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'SKIPPED'] as const;
export type RecipientStatus = (typeof RECIPIENT_STATUSES)[number];

const id = z.string().min(1).max(64);
const hour = z.number().int().min(0).max(24);

// ---------- Connection ----------
export const connectionSchema = z
  .object({
    provider: z.enum(MESSAGING_PROVIDERS),
    // In-house tool
    baseUrl: z.string().trim().url('Enter the API base URL, e.g. https://api.leadforyourbusiness.com').max(300).optional().or(z.literal('')),
    profileId: z.string().trim().max(120).optional().or(z.literal('')),
    /** Only sent when changing it; empty keeps the stored secret. */
    apiKey: z.string().trim().max(500).optional().or(z.literal('')),
    /** Optional business sender WhatsApp number (international format); empty keeps stored value. */
    senderNumber: z
      .string()
      .trim()
      .transform((v) => v.replace(/[\s()-]/g, ''))
      .refine((v) => v === '' || /^\+?[1-9]\d{7,14}$/.test(v), 'Enter a valid international WhatsApp number (e.g. +919876543210)')
      .transform((v) => (v && !v.startsWith('+') ? `+${v}` : v))
      .optional()
      .or(z.literal('')),
    // Meta Cloud API
    metaPhoneNumberId: z.string().trim().regex(/^\d*$/, 'Digits only').max(40).optional().or(z.literal('')),
    metaWabaId: z.string().trim().regex(/^\d*$/, 'Digits only').max(40).optional().or(z.literal('')),
    metaApiVersion: z.string().trim().regex(/^v\d+\.\d+$/, 'Like v23.0').default('v23.0'),
    /** Only sent when changing it; empty keeps the stored secret. */
    metaAccessToken: z.string().trim().max(1000).optional().or(z.literal('')),
    // Sending policy
    sendRatePerSecond: z.number().int().min(1).max(80).default(10),
    sendWindowStartHour: hour.default(9),
    sendWindowEndHour: hour.default(21),
  })
  .refine((c) => c.provider !== 'INHOUSE' || Boolean(c.baseUrl), { path: ['baseUrl'], message: 'API Base URL is required' })
  .refine((c) => c.provider !== 'META_CLOUD' || Boolean(c.metaPhoneNumberId && c.metaWabaId), {
    path: ['metaPhoneNumberId'],
    message: 'Phone number ID and WhatsApp Business Account ID are required',
  })
  .refine((c) => c.sendWindowStartHour < c.sendWindowEndHour, { path: ['sendWindowEndHour'], message: 'End must be after start' });
export type ConnectionInput = z.infer<typeof connectionSchema>;

export type TemplateVariableCategory =
  | 'customer'
  | 'order'
  | 'items'
  | 'branch'
  | 'shop'
  | 'payment'
  | 'gst'
  | 'totals'
  | 'otp'
  | 'static';

export interface TemplateVariableFieldDef {
  key: string;
  label: string;
  category: TemplateVariableCategory;
  source: string;
  example: string;
  scopes: readonly ('otp' | 'receipt')[];
}

/**
 * Extensible registry of Lakhan Food Corner fields available for WhatsApp template placeholders.
 * Adding a new field here + a resolver in backend/src/modules/marketing/template-variables.ts
 * automatically exposes it in Admin -> WhatsApp Connection dropdowns without touching send logic.
 */
export const WHATSAPP_TEMPLATE_FIELDS = [
  // OTP
  { key: 'otp.code', label: 'OTP verification code', category: 'otp', source: 'OtpChallenge / auth code', example: '654321', scopes: ['otp'] },

  // Customer
  { key: 'customer.name', label: 'Customer name', category: 'customer', source: 'Order.customerName ?? Customer.name', example: 'Priya', scopes: ['receipt'] },
  { key: 'customer.phone', label: 'Customer phone (10-digit)', category: 'customer', source: 'Customer.phone', example: '9876543210', scopes: ['receipt'] },
  { key: 'customer.waId', label: 'Customer WhatsApp ID', category: 'customer', source: 'toWaId(Customer.phone)', example: '919876543210', scopes: ['receipt'] },
  { key: 'customer.email', label: 'Customer email', category: 'customer', source: 'Customer.email', example: 'priya@example.com', scopes: ['receipt'] },
  { key: 'customer.gstin', label: 'Customer GSTIN', category: 'customer', source: 'Order.customerGstin ?? Customer.gstin', example: '36AABCU9603R1ZM', scopes: ['receipt'] },

  // Order
  { key: 'order.no', label: 'Order number (#42)', category: 'order', source: 'Order.orderNo', example: '#42', scopes: ['receipt'] },
  { key: 'order.number', label: 'Order number (42)', category: 'order', source: 'Order.orderNo', example: '42', scopes: ['receipt'] },
  { key: 'order.id', label: 'Order ID', category: 'order', source: 'Order.id', example: 'cm8xyz123', scopes: ['receipt'] },
  { key: 'order.type', label: 'Order type (Dine-in / Takeaway)', category: 'order', source: 'Order.type', example: 'Takeaway', scopes: ['receipt'] },
  { key: 'order.status', label: 'Order status', category: 'order', source: 'Order.status', example: 'PLACED', scopes: ['receipt'] },
  { key: 'order.tableLabel', label: 'Table label', category: 'order', source: 'DiningTable.label', example: 'T4', scopes: ['receipt'] },
  { key: 'order.note', label: 'Order note', category: 'order', source: 'Order.note', example: 'Less spicy', scopes: ['receipt'] },
  { key: 'order.createdAt', label: 'Order date & time (IST)', category: 'order', source: 'Order.createdAt', example: '10 Dec 2026, 12:30 pm', scopes: ['receipt'] },
  { key: 'order.billUrl', label: 'Shareable bill link', category: 'order', source: 'CUSTOMER_ORIGIN + /bill/ + Order.billToken', example: 'https://order.example.com/bill/tok_123', scopes: ['receipt'] },
  { key: 'order.billToken', label: 'Bill token', category: 'order', source: 'Order.billToken', example: 'tok_123', scopes: ['receipt'] },

  // Items
  { key: 'items.summary', label: 'Items summary (2x Dish, ...)', category: 'items', source: 'OrderItem[] (qty + name)', example: '2x Paneer Tikka, 1x Butter Naan', scopes: ['receipt'] },
  { key: 'items.count', label: 'Total item quantity', category: 'items', source: 'sum(OrderItem.qty)', example: '3', scopes: ['receipt'] },
  { key: 'items.lineCount', label: 'Distinct items count', category: 'items', source: 'OrderItem[].length', example: '2', scopes: ['receipt'] },

  // Branch
  { key: 'branch.name', label: 'Branch name', category: 'branch', source: 'Branch.name', example: 'Kukatpally', scopes: ['receipt'] },
  { key: 'branch.code', label: 'Branch code', category: 'branch', source: 'Branch.code', example: 'KUK', scopes: ['receipt'] },
  { key: 'branch.address', label: 'Branch address', category: 'branch', source: 'Branch.isMain ? Settings.address : Branch.address', example: 'Road No 1, KPHB', scopes: ['receipt'] },
  { key: 'branch.phone', label: 'Branch phone', category: 'branch', source: 'Branch.isMain ? Settings.phone : Branch.phone', example: '9876543210', scopes: ['receipt'] },
  { key: 'branch.gstin', label: 'Branch GSTIN', category: 'branch', source: 'Branch.isMain ? Settings.gstin : Branch.gstin', example: '36AABFL1234F1Z5', scopes: ['receipt'] },
  { key: 'branch.fssaiNo', label: 'Branch FSSAI number', category: 'branch', source: 'Branch.isMain ? Settings.fssaiNo : Branch.fssaiNo', example: '13624011000123', scopes: ['receipt'] },

  // Shop
  { key: 'shop.name', label: 'Shop name', category: 'shop', source: 'Settings.shopName', example: 'Lakhan Food Corner', scopes: ['otp', 'receipt'] },
  { key: 'shop.address', label: 'Shop address', category: 'shop', source: 'Settings.address', example: 'Hyderabad', scopes: ['receipt'] },
  { key: 'shop.phone', label: 'Shop phone', category: 'shop', source: 'Settings.phone', example: '9876543210', scopes: ['receipt'] },

  // Payment
  { key: 'payment.status', label: 'Payment status', category: 'payment', source: 'Order.paymentStatus', example: 'PAID', scopes: ['receipt'] },
  { key: 'payment.method', label: 'Payment method', category: 'payment', source: 'Payment.method', example: 'UPI', scopes: ['receipt'] },
  { key: 'payment.channel', label: 'Payment channel (Online / Counter)', category: 'payment', source: 'Payment.provider', example: 'ONLINE', scopes: ['receipt'] },
  { key: 'payment.amount', label: 'Paid amount (₹)', category: 'payment', source: 'formatINR(Payment.amountPaise ?? Order.totalPaise)', example: '₹252.00', scopes: ['receipt'] },
  { key: 'payment.paidAt', label: 'Paid date & time (IST)', category: 'payment', source: 'Order.paidAt', example: '10 Dec 2026, 12:31 pm', scopes: ['receipt'] },

  // GST & Invoice
  { key: 'gst.invoiceNumber', label: 'Invoice / Bill number', category: 'gst', source: 'Invoice.number', example: 'KUK/2627/000042', scopes: ['receipt'] },
  { key: 'gst.billType', label: 'Bill type (GST / NON_GST)', category: 'gst', source: 'Order.billType', example: 'GST', scopes: ['receipt'] },
  { key: 'gst.ratePercent', label: 'GST rate (%)', category: 'gst', source: 'Order.gstRateBp / 100', example: '5%', scopes: ['receipt'] },
  { key: 'gst.taxableAmount', label: 'Taxable amount (₹)', category: 'gst', source: 'formatINR(Order.taxablePaise)', example: '₹240.00', scopes: ['receipt'] },
  { key: 'gst.cgstAmount', label: 'CGST amount (₹)', category: 'gst', source: 'formatINR(Order.cgstPaise)', example: '₹6.00', scopes: ['receipt'] },
  { key: 'gst.sgstAmount', label: 'SGST amount (₹)', category: 'gst', source: 'formatINR(Order.sgstPaise)', example: '₹6.00', scopes: ['receipt'] },
  { key: 'gst.totalTaxAmount', label: 'Total GST (CGST + SGST) (₹)', category: 'gst', source: 'formatINR(Order.cgstPaise + Order.sgstPaise)', example: '₹12.00', scopes: ['receipt'] },
  { key: 'gst.sacCode', label: 'SAC code', category: 'gst', source: 'Settings.sacCode', example: '996331', scopes: ['receipt'] },

  // Totals & Discounts
  { key: 'totals.subtotal', label: 'Subtotal (₹)', category: 'totals', source: 'formatINR(Order.subtotalPaise)', example: '₹260.00', scopes: ['receipt'] },
  { key: 'totals.discount', label: 'Total discount (₹)', category: 'totals', source: 'formatINR(Order.discountPaise)', example: '₹20.00', scopes: ['receipt'] },
  { key: 'totals.couponCode', label: 'Coupon code', category: 'totals', source: 'Order.couponCode', example: 'WELCOME20', scopes: ['receipt'] },
  { key: 'totals.couponDiscount', label: 'Coupon discount (₹)', category: 'totals', source: 'formatINR(Order.couponDiscountPaise)', example: '₹20.00', scopes: ['receipt'] },
  { key: 'totals.total', label: 'Grand total (₹)', category: 'totals', source: 'formatINR(Order.totalPaise)', example: '₹252.00', scopes: ['receipt'] },
  { key: 'totals.totalPaise', label: 'Grand total (paise)', category: 'totals', source: 'String(Order.totalPaise)', example: '25200', scopes: ['receipt'] },

  // Static
  { key: 'static.text', label: 'Custom static text', category: 'static', source: 'Admin static input', example: 'Thank you for visiting!', scopes: ['otp', 'receipt'] },
] as const satisfies readonly TemplateVariableFieldDef[];

export type TemplateVariableFieldKey = (typeof WHATSAPP_TEMPLATE_FIELDS)[number]['key'];
export const TEMPLATE_VARIABLE_FIELD_KEYS = WHATSAPP_TEMPLATE_FIELDS.map((f) => f.key) as [
  TemplateVariableFieldKey,
  ...TemplateVariableFieldKey[],
];

export const templatePlaceholderMappingSchema = z.object({
  index: z.number().int().min(0).max(50),
  field: z.enum(TEMPLATE_VARIABLE_FIELD_KEYS),
  fallback: z.string().trim().max(200).optional(),
});
export type TemplatePlaceholderMapping = z.infer<typeof templatePlaceholderMappingSchema>;

export const templateMappingConfigSchema = z.object({
  body: z.array(templatePlaceholderMappingSchema).max(20).default([]),
  headerImageUrl: z.string().trim().url('Enter a valid http(s) header image URL').max(500).nullable().optional().or(z.literal('')),
  buttons: z.array(templatePlaceholderMappingSchema).max(5).optional(),
});
export type TemplateMappingConfig = z.infer<typeof templateMappingConfigSchema>;

export interface TemplateMappingsState {
  otp?: TemplateMappingConfig | null;
  receipt?: TemplateMappingConfig | null;
}

export const selectedTemplatesSchema = z.object({
  otpTemplateName: z.string().trim().min(1).max(120).nullable().optional(),
  otpTemplateLanguage: z.string().trim().min(1).max(32).nullable().optional(),
  otpMapping: templateMappingConfigSchema.nullable().optional(),
  receiptTemplateName: z.string().trim().min(1).max(120).nullable().optional(),
  receiptTemplateLanguage: z.string().trim().min(1).max(32).nullable().optional(),
  receiptMapping: templateMappingConfigSchema.nullable().optional(),
});
export type SelectedTemplatesInput = z.infer<typeof selectedTemplatesSchema>;

export interface WebhookLogEntry {
  id: string;
  at: string;
  ok: boolean;
  event: string;
  status: string | null;
  messageId: string | null;
  detail: string;
}

export interface ConnectionDto {
  provider: MessagingProvider;
  baseUrl: string;
  profileId: string;
  hasApiKey: boolean;
  hasSenderNumber?: boolean;
  senderNumberMasked?: string | null;
  metaPhoneNumberId: string;
  metaWabaId: string;
  metaApiVersion: string;
  hasMetaAccessToken: boolean;
  sendRatePerSecond: number;
  sendWindowStartHour: number;
  sendWindowEndHour: number;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  /** Public URL your tool should send delivery/opt-out callbacks to. */
  callbackBaseUrl: string;
  /** Currently configured backend OTP template name (persisted selection or WHATSAPP_OTP_TEMPLATE), if any. */
  activeOtpTemplate?: string | null;
  otpTemplateName?: string | null;
  otpTemplateLanguage?: string | null;
  otpMapping?: TemplateMappingConfig | null;
  receiptTemplateName?: string | null;
  receiptTemplateLanguage?: string | null;
  receiptMapping?: TemplateMappingConfig | null;
  /** Inbound webhook verification status and recent delivery log (separate from outbound Test Connection). */
  lastWebhookAt?: string | null;
  lastWebhookOk?: boolean | null;
  lastWebhookEvent?: string | null;
  lastWebhookMessage?: string | null;
  webhookLogs?: WebhookLogEntry[];
  outboundLogs?: WebhookLogEntry[];
}

export type TemplateHeaderType = 'NONE' | 'TEXT' | 'IMAGE' | 'DOCUMENT' | 'VIDEO';

export interface TemplateButtonInfo {
  index: number;
  type: string;
  text?: string;
  url?: string;
  hasVariable: boolean;
}

export interface TemplateInfo {
  name: string;
  language: string;
  category: string;
  status: string;
  body: string;
  /** Number of {{n}} placeholders in the body. */
  variableCount: number;
  /** Sorted placeholder indices found in body (e.g. [1, 2, 3]). */
  bodyPlaceholders?: number[];
  hasImageHeader: boolean;
  headerType?: TemplateHeaderType;
  headerText?: string | null;
  headerHasVariable?: boolean;
  buttons?: TemplateButtonInfo[];
  buttonParamCount?: number;
}

// ---------- Audience ----------
export const audienceFilterSchema = z.object({
  /** Ordered at least once in the last N days. */
  lastOrderWithinDays: z.number().int().min(1).max(3650).optional(),
  /** Has not ordered for at least N days (win-back). */
  noOrderForDays: z.number().int().min(1).max(3650).optional(),
  minOrders: z.number().int().min(0).max(100000).optional(),
  minSpentPaise: z.number().int().min(0).max(1_000_000_000).optional(),
  /** Ever ordered any of these dishes. */
  orderedItemIds: z.array(id).max(50).optional(),
  /** Has ordered this way at least once. */
  orderType: z.enum(ORDER_TYPES).optional(),
  /** First visit within the last N days. */
  joinedWithinDays: z.number().int().min(1).max(3650).optional(),
});
export type AudienceFilter = z.infer<typeof audienceFilterSchema>;

export interface AudiencePreview {
  count: number;
  optedInTotal: number;
  sample: { name: string | null; phoneMasked: string; orders: number; spentPaise: number; lastOrderAt: string | null }[];
}

// ---------- Campaigns ----------
export const VARIABLE_SOURCES = ['NAME', 'SHOP_NAME', 'STATIC'] as const;
export type VariableSource = (typeof VARIABLE_SOURCES)[number];

export const templateVariableSchema = z.object({
  source: z.enum(VARIABLE_SOURCES),
  /** STATIC: the text. NAME: fallback when the customer has no name. */
  value: z.string().trim().max(200).default(''),
});

export const campaignSchema = z.object({
  name: z.string().trim().min(2).max(80),
  audience: audienceFilterSchema,
  templateName: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'Template names use lowercase letters, digits and _'),
  templateLanguage: z.string().trim().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Like en or en_US').default('en'),
  variables: z.array(templateVariableSchema).max(10).default([]),
  headerImageUrl: z.string().trim().url().max(500).optional().nullable().or(z.literal('')),
});
export type CampaignInput = z.infer<typeof campaignSchema>;

export const scheduleCampaignSchema = z.object({
  /** Omit or null to send now (within the allowed sending hours). */
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
});

export const testSendSchema = z.object({
  phone: z
    .string()
    .transform((s) => s.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, ''))
    .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number')),
});

export interface CampaignDto {
  id: string;
  name: string;
  status: CampaignStatus;
  audience: AudienceFilter;
  templateName: string;
  templateLanguage: string;
  variables: { source: VariableSource; value: string }[];
  headerImageUrl: string | null;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  lastError: string | null;
  counts: Record<RecipientStatus, number> & { total: number };
}

export interface CampaignRecipientDto {
  id: string;
  name: string | null;
  phoneMasked: string;
  status: RecipientStatus;
  error: string | null;
  sentAt: string | null;
  updatedAt: string;
}

// ---------- Customer preference ----------
export const marketingPreferenceSchema = z.object({ optIn: z.boolean() });

// ---------- Integration API (called by the WhatsApp tool) ----------
export const apiKeyCreateSchema = z.object({ name: z.string().trim().min(2).max(60) });

export interface ApiKeyDto {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export const integrationOptOutSchema = z.object({
  phone: z.string().trim().min(10).max(16),
  reason: z.string().trim().max(200).optional(),
});

export const integrationStatusSchema = z.object({
  messageId: z.string().trim().min(1).max(200),
  status: z.enum(['sent', 'delivered', 'read', 'failed']),
  error: z.string().trim().max(500).optional(),
  timestamp: z.string().datetime({ offset: true }).optional(),
});

export const integrationContactsQuerySchema = z.object({
  updatedSince: z.string().datetime({ offset: true }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(200),
});

export interface IntegrationContact {
  /** E.164 without "+", e.g. 919876543210 */
  waId: string;
  name: string | null;
  optedInAt: string;
  orders: number;
  totalSpentPaise: number;
  lastOrderAt: string | null;
  firstSeenAt: string;
}

/** "******3210" for display. */
export const maskPhone = (p: string) => `******${p.slice(-4)}`;
/** Indian 10-digit number → WhatsApp ID (E.164 without +). */
export const toWaId = (phone10: string) => `91${phone10}`;
