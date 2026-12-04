import path from 'path';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

// Load .env when present (Node >= 21.7). Real environments set variables directly.
try {
  process.loadEnvFile?.();
} catch {
  try {
    process.loadEnvFile?.(path.resolve(__dirname, '..', '.env'));
  } catch {
    try {
      process.loadEnvFile?.(path.resolve(process.cwd(), 'backend', '.env'));
    } catch {
      /* no .env file — rely on the environment */
    }
  }
}

/** Example key from .env.example — rejected in production. */
const DEV_ENCRYPTION_KEY = 'ZGV2LW9ubHktZXhhbXBsZS1rZXktZG8tbm90LXVzZSE=';

const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const phoneAllowlist = z
  .string()
  .optional()
  .default('')
  .transform((raw) =>
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  .refine((phones) => phones.every((p) => /^[6-9]\d{9}$/.test(p)), 'must be comma-separated 10-digit Indian mobile numbers');

function isHttpUrl(rawUrl: string): boolean {
  try {
    const p = new URL(rawUrl).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

function isLocalOrigin(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
  } catch {
    return true;
  }
}

const originUrl = z.string().url().refine(isHttpUrl, 'must use http:// or https://');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().default(4000),
    DATABASE_URL: z.string().min(1),
    JWT_CUSTOMER_SECRET: z.string().min(32),
    JWT_STAFF_SECRET: z.string().min(32),
    WEB_ORIGIN: originUrl.default('http://localhost:3000'),
    CUSTOMER_ORIGIN: originUrl.default('http://localhost:3001'),
    PUBLIC_API_ORIGIN: originUrl.optional(),
    RENDER_EXTERNAL_URL: originUrl.optional(),
    LEAD_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
    COOKIE_SECURE: bool,
    WHATSAPP_PROVIDER: z.enum(['console', 'connection', 'disabled']).default('console'),
    WHATSAPP_OTP_TEMPLATE: z.string().trim().min(1).optional(),
    WHATSAPP_OTP_LANGUAGE: z.string().trim().min(1).default('en'),
    WHATSAPP_RECEIPT_HEADER_IMAGE_URL: originUrl.optional(),
    DEVELOPER_USERNAMES: z
      .string()
      .optional()
      .default('')
      .transform((raw) =>
        raw
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    OTP_DEV_ECHO: bool,
    DEMO_OTP_ENABLED: bool,
    DEMO_OTP_KEY: z.string().trim().min(16).optional(),
    DEMO_OTP_PHONES: phoneAllowlist,
    SMTP_ENABLED: bool,
    SMTP_HOST: z.string().trim().min(1).default('smtp.gmail.com'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
    SMTP_SECURE: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    SMTP_USER: z.string().trim().min(1).optional(),
    SMTP_PASS: z.string().min(1).optional(),
    SMTP_FROM: z.string().trim().min(1).optional(),
    OWNER_ALERT_EMAIL: z.string().trim().email().optional(),
    PAYMENT_PROVIDER: z.enum(['counter', 'mock', 'razorpay']).default('counter'),
    RAZORPAY_KEY_ID: z.string().trim().min(1).optional(),
    RAZORPAY_KEY_SECRET: z.string().trim().min(1).optional(),
    RAZORPAY_WEBHOOK_SECRET: z.string().trim().min(1).optional(),
    /** Where uploaded menu photos are stored locally when Cloudinary is not configured. */
    UPLOAD_DIR: z.string().default('uploads'),
    /** Optional Cloudinary credentials for menu-image uploads; all three must be set together. */
    CLOUDINARY_CLOUD_NAME: z.string().trim().min(1).optional(),
    CLOUDINARY_API_KEY: z.string().trim().min(1).optional(),
    CLOUDINARY_API_SECRET: z.string().trim().min(1).optional(),
    CLOUDINARY_FOLDER: z.string().trim().min(1).default('lakhan-food-corner/menu'),
    /** 32 random bytes, base64 — encrypts WhatsApp API keys/tokens stored in the database. */
    DATA_ENCRYPTION_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64 encoded (openssl rand -base64 32)'),
  })
  .superRefine((c, ctx) => {
    const cldSet = [c.CLOUDINARY_CLOUD_NAME, c.CLOUDINARY_API_KEY, c.CLOUDINARY_API_SECRET].filter(Boolean).length;
    if (cldSet > 0 && cldSet < 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['CLOUDINARY_CLOUD_NAME'],
        message: 'CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must all be set together',
      });
    }
    if (c.SMTP_ENABLED && (!c.SMTP_USER || !c.SMTP_PASS)) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMTP_USER'],
        message: 'SMTP_USER and SMTP_PASS must be set when SMTP_ENABLED=true',
      });
    }
    if (c.PAYMENT_PROVIDER === 'razorpay' && (!c.RAZORPAY_KEY_ID || !c.RAZORPAY_KEY_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['RAZORPAY_KEY_ID'],
        message: 'RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be set when PAYMENT_PROVIDER=razorpay',
      });
    }
    if (c.NODE_ENV !== 'production') return;
    if (isLocalOrigin(c.WEB_ORIGIN)) ctx.addIssue({ code: 'custom', path: ['WEB_ORIGIN'], message: 'must be set to the production admin URL (not localhost)' });
    if (isLocalOrigin(c.CUSTOMER_ORIGIN)) ctx.addIssue({ code: 'custom', path: ['CUSTOMER_ORIGIN'], message: 'must be set to the production customer URL (not localhost)' });
    if (c.OTP_DEV_ECHO) ctx.addIssue({ code: 'custom', path: ['OTP_DEV_ECHO'], message: 'must be false in production' });
    if (c.DEMO_OTP_ENABLED && !c.DEMO_OTP_KEY) {
      ctx.addIssue({ code: 'custom', path: ['DEMO_OTP_KEY'], message: 'must be set (min 16 chars) when DEMO_OTP_ENABLED=true in production' });
    }
    if (c.PAYMENT_PROVIDER === 'mock') ctx.addIssue({ code: 'custom', path: ['PAYMENT_PROVIDER'], message: 'mock is not allowed in production' });
    if (c.WHATSAPP_PROVIDER !== 'connection') {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_PROVIDER'],
        message: 'must be set to "connection" in production for real WhatsApp OTP',
      });
    }
    if (!c.COOKIE_SECURE) ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'must be true in production (HTTPS)' });
    if (c.DATA_ENCRYPTION_KEY === DEV_ENCRYPTION_KEY)
      ctx.addIssue({ code: 'custom', path: ['DATA_ENCRYPTION_KEY'], message: 'replace the example key' });
    if (c.JWT_CUSTOMER_SECRET.startsWith('change-me') || c.JWT_STAFF_SECRET.startsWith('change-me'))
      ctx.addIssue({ code: 'custom', path: ['JWT_*_SECRET'], message: 'replace the example secrets' });
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast with variable names only — never print secret values.
  const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
  throw new Error(`Invalid API configuration:\n${problems}`);
}

export const config = parsed.data;
export type AppConfig = typeof config;

/** Timing-safe check for server-side demo proxy requests when DEMO_OTP_ENABLED=true. */
export function isAuthorizedDemoKey(demoKey?: string): boolean {
  if (!config.DEMO_OTP_ENABLED) return false;
  if (!config.DEMO_OTP_KEY) return config.NODE_ENV !== 'production';
  if (!demoKey) return false;
  const a = Buffer.from(demoKey);
  const b = Buffer.from(config.DEMO_OTP_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}
