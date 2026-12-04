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

export const selectedTemplatesSchema = z.object({
  otpTemplateName: z.string().trim().min(1).max(120).nullable().optional(),
  otpTemplateLanguage: z.string().trim().min(1).max(32).nullable().optional(),
  receiptTemplateName: z.string().trim().min(1).max(120).nullable().optional(),
  receiptTemplateLanguage: z.string().trim().min(1).max(32).nullable().optional(),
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
  receiptTemplateName?: string | null;
  receiptTemplateLanguage?: string | null;
  /** Inbound webhook verification status and recent delivery log (separate from outbound Test Connection). */
  lastWebhookAt?: string | null;
  lastWebhookOk?: boolean | null;
  lastWebhookEvent?: string | null;
  lastWebhookMessage?: string | null;
  webhookLogs?: WebhookLogEntry[];
  outboundLogs?: WebhookLogEntry[];
}

export interface TemplateInfo {
  name: string;
  language: string;
  category: string;
  status: string;
  body: string;
  /** Number of {{n}} placeholders in the body. */
  variableCount: number;
  hasImageHeader: boolean;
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
