import { z } from 'zod';
import {
  ATTENDANCE_STATUSES,
  BILL_TYPES,
  LEAVE_TYPES,
  OFFER_TYPES,
  ORDER_STATUSES,
  ORDER_TYPES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  ROLES,
  SALARY_BASES,
  SALARY_TYPES,
  SERVING_UNITS,
} from './enums';

/** Request contracts. The API validates every body/query with these; the web reuses them for forms. */

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const id = z.string().min(1).max(64);
const paise = z.number().int().min(0).max(100_000_000);

/** Indian mobile number; accepts +91 / 0 prefixes and spaces, normalises to 10 digits. */
export const phoneSchema = z
  .string()
  .transform((s) => s.replace(/[\s-]/g, '').replace(/^(\+91|91|0)(?=\d{10}$)/, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number'));

export const GSTIN_REGEX = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
export const gstinSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(GSTIN_REGEX, 'Enter a valid 15-character GSTIN');

// ---------- Customer auth ----------
export const requestOtpSchema = z.object({ phone: phoneSchema });
export const verifyOtpSchema = z.object({
  phone: phoneSchema,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  name: z.string().trim().max(80).optional(),
  consent: z.literal(true, { error: 'Please accept to continue' }),
  /** Separate, optional consent for WhatsApp offers (never pre-ticked). */
  marketingOptIn: z.boolean().optional(),
});

export const emailSchema = z.string().trim().toLowerCase().email('Enter a valid email address').max(160);
export const requestEmailOtpSchema = z.object({ email: emailSchema });
export const verifyEmailOtpSchema = z.object({
  email: emailSchema,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  /** Optional mobile number if linking to a customer record; email verification never marks mobile as verified. */
  phone: phoneSchema.optional(),
  name: z.string().trim().max(80).optional(),
  consent: z.literal(true, { error: 'Please accept to continue' }),
});
export const verifyMyEmailOtpSchema = z.object({
  email: emailSchema,
  code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
});

// ---------- Orders ----------
export const orderItemInputSchema = z.object({
  menuItemId: id,
  variantId: id.optional(),
  qty: z.number().int().min(1).max(50),
});

const branchCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3}$/, 'Exactly 3 letters or digits');
const couponCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{3,20}$/, '3–20 letters or digits, no spaces');

export const quoteOrderSchema = z.object({
  /** Branch whose QR was scanned; omitted = main branch. */
  branchCode: branchCode.optional(),
  couponCode: couponCode.optional(),
  /** Ignored: the admin's GST switch decides the bill type. Accepted so older clients keep working. */
  billType: z.enum(BILL_TYPES).optional(),
  items: z.array(orderItemInputSchema).min(1, 'Your cart is empty').max(50),
});

export const createOrderSchema = quoteOrderSchema.extend({
  idempotencyKey: z.string().uuid(),
  type: z.enum(ORDER_TYPES),
  tableToken: z.string().max(64).optional(),
  customerGstin: gstinSchema.optional(),
  customerName: z.string().trim().max(80).optional(),
  note: z.string().trim().max(300).optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_STATUSES),
  reason: z.string().trim().max(300).optional(),
});

export const markPaidSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  reference: z.string().trim().max(100).optional(),
});

export const refundSchema = z.object({
  reason: z.string().trim().min(3, 'Please give a reason').max(300),
});

export const razorpayVerifySchema = z.object({
  razorpayOrderId: z.string().trim().min(1),
  razorpayPaymentId: z.string().trim().min(1),
  razorpaySignature: z.string().trim().min(1),
});

export const orderListQuerySchema = z.object({
  branchId: id.optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  type: z.enum(ORDER_TYPES).optional(),
  billType: z.enum(BILL_TYPES).optional(),
  paymentStatus: z.enum(PAYMENT_STATUSES).optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  from: dateStr.optional(),
  to: dateStr.optional(),
  q: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

// ---------- Menu ----------
export const categorySchema = z.object({
  branchId: id.nullable().optional(),
  name: z.string().trim().min(1).max(60),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  active: z.boolean().default(true),
});

export const menuItemVariantSchema = z.object({
  id: id.optional(),
  quantity: z.coerce.number().positive('Size must be greater than 0').max(100_000),
  unit: z.enum(SERVING_UNITS),
  pricePaise: paise,
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  available: z.boolean().default(true),
});

export const menuItemSchema = z.object({
  categoryId: id,
  branchId: id.nullable().optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional().nullable(),
  pricePaise: paise,
  isVeg: z.boolean().default(true),
  available: z.boolean().default(true),
  /** Uploaded photo (/api/uploads/…) or an external https image link. */
  imageUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => /^\/api\/uploads\/[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(v) || /^https:\/\//.test(v), 'Upload a photo or use an https:// image link')
    .optional()
    .nullable()
    .or(z.literal('')),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  variants: z.array(menuItemVariantSchema).max(20).optional().default([]),
});

export const availabilitySchema = z.object({ available: z.boolean() });

export const offerSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    type: z.enum(OFFER_TYPES),
    value: z.number().int().min(1).max(100_000_000),
    itemId: id.nullable().optional(),
    categoryId: id.nullable().optional(),
    startsAt: z.string().datetime({ offset: true }).nullable().optional(),
    endsAt: z.string().datetime({ offset: true }).nullable().optional(),
    active: z.boolean().default(true),
    /** null = every branch. */
    branchId: id.nullable().optional(),
  })
  .refine((o) => o.type !== 'PERCENT' || o.value <= 100, {
    path: ['value'],
    message: 'Percent must be 1–100',
  })
  .refine((o) => Boolean(o.itemId) !== Boolean(o.categoryId), {
    path: ['itemId'],
    message: 'Choose either one item or one category',
  })
  .refine((o) => !o.startsAt || !o.endsAt || o.startsAt < o.endsAt, {
    path: ['endsAt'],
    message: 'End must be after start',
  });

const loginEmailSchema = z.string().trim().toLowerCase().email('Enter a valid email address').max(120);
const branchPasswordSchema = z
  .string()
  .min(8, 'At least 8 characters')
  .max(200)
  .refine((s) => s.trim().length >= 8, 'Password cannot be blank spaces');

// ---------- Branches & coupons ----------
export const branchSchema = z.object({
  code: branchCode,
  name: z.string().trim().min(1).max(60),
  address: z.string().trim().max(300).default(''),
  phone: z.string().trim().max(20).default(''),
  gstin: gstinSchema.nullable().optional().or(z.literal('')),
  fssaiNo: z.string().trim().max(20).nullable().optional(),
  active: z.boolean().default(true),
  loginEmail: loginEmailSchema.nullable().optional().or(z.literal('')),
  loginPassword: branchPasswordSchema.optional().or(z.literal('')),
});

/** Branch price; null = follow the main price. */
export const branchPriceSchema = z.object({ pricePaise: paise.nullable() });

export const couponSchema = z
  .object({
    code: couponCode,
    type: z.enum(OFFER_TYPES),
    value: z.number().int().min(1).max(100_000_000),
    maxDiscountPaise: z.number().int().min(1).max(100_000_000).nullable().optional(),
    minOrderPaise: paise.default(0),
    /** Dishes / categories it discounts; both empty = whole order. */
    itemIds: z.array(id).max(200).default([]),
    categoryIds: z.array(id).max(50).default([]),
    branchId: id.nullable().optional(),
    startsAt: z.string().datetime({ offset: true }).nullable().optional(),
    endsAt: z.string().datetime({ offset: true }).nullable().optional(),
    usageLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
    perCustomerLimit: z.number().int().min(1).max(1000).nullable().optional(),
    active: z.boolean().default(true),
  })
  .refine((c) => c.type !== 'PERCENT' || c.value <= 90, { path: ['value'], message: 'Percent must be 1–90' })
  .refine((c) => !c.startsAt || !c.endsAt || Date.parse(c.startsAt) < Date.parse(c.endsAt), { path: ['endsAt'], message: 'End must be after start' });

export const branchQuerySchema = z.object({ branchId: id.optional() });

// ---------- Tables ----------
export const tableSchema = z.object({
  label: z.string().trim().min(1).max(30),
  active: z.boolean().default(true),
});

// ---------- Settings ----------
export const settingsSchema = z.object({
  shopName: z.string().trim().min(1).max(80),
  address: z.string().trim().max(300).default(''),
  phone: z.string().trim().max(20).default(''),
  gstin: gstinSchema.nullable().optional().or(z.literal('')),
  fssaiNo: z.string().trim().max(20).nullable().optional(),
  /** Optional here: the admin's GST switch (PUT /admin/settings/gst) is the usual way to change it. */
  gstEnabled: z.boolean().optional(),
  /** Basis points, 500 = 5 %. */
  gstRateBp: z.number().int().min(0).max(2800),
  /** Legacy (customers no longer choose); kept for stored rows. */
  allowNonGstBill: z.boolean().default(false),
  sacCode: z.string().trim().max(10).default('996331'),
  billFooter: z.string().trim().max(200).default(''),
});

/** Admin's one-tap GST switch: on = GST invoices, off = non-GST bills for every new order. */
export const gstSwitchSchema = z.object({ gstEnabled: z.boolean(), branchId: id.optional() });

// ---------- Staff auth & employees ----------
export const staffLoginSchema = z.object({
  username: z.string().trim().toLowerCase().min(3, 'Enter your username or email').max(120),
  password: z.string().min(1, 'Enter your password').max(200),
});

export const employeeSchema = z.object({
  name: z.string().trim().min(1).max(80),
  phone: z.string().trim().max(15).default(''),
  designation: z.string().trim().max(60).default(''),
  role: z.enum(ROLES),
  branchId: id.nullable().optional(),
  branchIds: z.array(id).max(50).optional(),
  salaryType: z.enum(SALARY_TYPES).default('MONTHLY'),
  monthlySalaryPaise: paise.default(0),
  dailyRatePaise: paise.default(0),
  joinDate: dateStr,
  exitDate: dateStr.nullable().optional(),
  active: z.boolean().default(true),
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._-]{3,40}$/, '3–40 letters, digits, . _ -')
    .nullable()
    .optional()
    .or(z.literal('')),
  /** Only sent when setting/changing a password. */
  password: z.string().min(8, 'At least 8 characters').max(200).optional().or(z.literal('')),
});

// ---------- Attendance & leave ----------
export const attendanceUpsertSchema = z.object({
  employeeId: id,
  date: dateStr,
  status: z.enum(ATTENDANCE_STATUSES),
  checkInAt: z.string().datetime({ offset: true }).nullable().optional(),
  checkOutAt: z.string().datetime({ offset: true }).nullable().optional(),
  note: z.string().trim().max(200).optional(),
});

export const attendanceQuerySchema = z.object({
  from: dateStr,
  to: dateStr,
  employeeId: id.optional(),
});

export const attendanceActionSchema = z.object({
  employeeId: id,
  date: dateStr.optional(),
});

export const leaveRequestSchema = z
  .object({
    type: z.enum(LEAVE_TYPES),
    fromDate: dateStr,
    toDate: dateStr,
    reason: z.string().trim().max(300).default(''),
    /** Admin may file leave on behalf of an employee. */
    employeeId: id.optional(),
    /** Admin-recorded leave is approved in the same step. */
    approveNow: z.boolean().optional(),
  })
  .refine((l) => l.fromDate <= l.toDate, { path: ['toDate'], message: 'End date before start' });

export const leaveDecisionSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().trim().max(300).optional(),
});

export const compOffGrantSchema = z.object({
  employeeId: id,
  earnedDate: dateStr,
  note: z.string().trim().max(200).default(''),
});

export const holidaySchema = z.object({
  date: dateStr,
  name: z.string().trim().min(1).max(60),
});

// ---------- Payroll ----------
export const payrollPolicySchema = z.object({
  salaryBasis: z.enum(SALARY_BASES),
  fixedDaysPerMonth: z.number().int().min(20).max(31),
  halfDayPercent: z.number().int().min(0).max(100),
  paidCasualLeavePerMonth: z.number().int().min(0).max(31),
  paidSickLeavePerMonth: z.number().int().min(0).max(31),
  weeklyOffDays: z.array(z.number().int().min(0).max(6)).max(7),
  paidHolidays: z.boolean(),
  unmarkedWorkingDay: z.enum(['ABSENT', 'PRESENT']),
  compOffValidityDays: z.number().int().min(1).max(366),
});

export const payrollRunSchema = z.object({ month: monthStr });

export const payslipAdjustmentSchema = z.object({
  label: z.string().trim().min(1).max(60),
  /** Positive = bonus/allowance, negative = deduction/advance. */
  amountPaise: z.number().int().min(-100_000_000).max(100_000_000),
});

// ---------- Common ----------
export const paginationSchema = z.object({
  q: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const reportQuerySchema = z.object({ from: dateStr, to: dateStr, branchId: id.optional() });

export const reportDashboardQuerySchema = z
  .object({
    from: dateStr,
    to: dateStr,
    branchId: id.optional(),
    hour: z.coerce.number().int().min(0).max(23).optional(),
  })
  .refine((q) => q.from <= q.to, { path: ['to'], message: 'End date is before start date' })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 92, { path: ['from'], message: 'Choose up to 92 days' });

export const analyticsQuerySchema = z
  .object({ from: dateStr, to: dateStr, branchId: id.optional() })
  .refine((q) => q.from <= q.to, { path: ['to'], message: 'End date is before start date' })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 <= 366, { path: ['from'], message: 'Choose up to one year' });

export type StaffLoginInput = z.infer<typeof staffLoginSchema>;
export type OrderListQuery = z.infer<typeof orderListQuerySchema>;
export type RequestOtpInput = z.input<typeof requestOtpSchema>;
export type VerifyOtpInput = z.input<typeof verifyOtpSchema>;
export type QuoteOrderInput = z.infer<typeof quoteOrderSchema>;
export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type CategoryInput = z.infer<typeof categorySchema>;
export type MenuItemInput = z.infer<typeof menuItemSchema>;
export type OfferInput = z.infer<typeof offerSchema>;
export type BranchInput = z.infer<typeof branchSchema>;
export type CouponInput = z.infer<typeof couponSchema>;
export type SettingsInput = z.infer<typeof settingsSchema>;
export type EmployeeInput = z.infer<typeof employeeSchema>;
export type AttendanceUpsertInput = z.infer<typeof attendanceUpsertSchema>;
export type AttendanceActionInput = z.infer<typeof attendanceActionSchema>;
export type LeaveRequestInput = z.infer<typeof leaveRequestSchema>;
export type LeaveDecisionInput = z.infer<typeof leaveDecisionSchema>;
export type PayrollPolicyInput = z.infer<typeof payrollPolicySchema>;
