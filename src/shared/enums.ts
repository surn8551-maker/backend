/**
 * Enumerations shared by API (Prisma enums mirror these) and web.
 * Keep in sync with apps/api/prisma/schema.prisma.
 */
export const ORDER_TYPES = ['DINE_IN', 'TAKEAWAY'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

/** GST = tax invoice with CGST/SGST lines; NON_GST = bill without tax lines (separate number series). */
export const BILL_TYPES = ['GST', 'NON_GST'] as const;
export type BillType = (typeof BILL_TYPES)[number];

/** Orders go straight to the kitchen when placed; payment is tracked separately (PaymentStatus). */
export const ORDER_STATUSES = [
  'PLACED',
  'PREPARING',
  'READY',
  'COMPLETED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Allowed order status transitions. The API rejects anything else. */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY', 'CANCELLED'],
  READY: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

/** REFUNDED: admin returned the money because the service was not provided. */
export const PAYMENT_STATUSES = ['UNPAID', 'PAID', 'REFUNDED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_METHODS = ['CASH', 'UPI', 'CARD', 'ONLINE'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_CHANNELS = ['ONLINE', 'COUNTER'] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

export const ROLES = ['OWNER', 'MANAGER', 'CASHIER', 'CHEF', 'STAFF'] as const;
export type Role = (typeof ROLES)[number];

export const OFFER_TYPES = ['PERCENT', 'FLAT'] as const;
export type OfferType = (typeof OFFER_TYPES)[number];

export const SERVING_UNITS = ['ML', 'L', 'GRAMS', 'KG', 'PCS', 'PLATE'] as const;
export type ServingUnit = (typeof SERVING_UNITS)[number];

export const SERVING_UNIT_LABELS: Record<ServingUnit, string> = {
  ML: 'ml',
  L: 'L',
  GRAMS: 'grams',
  KG: 'kg',
  PCS: 'pcs',
  PLATE: 'plate',
};

export function formatServingSize(quantity: number, unit: ServingUnit): string {
  const cleanQty = Number.isInteger(quantity) ? String(quantity) : String(Number(quantity.toFixed(2)));
  return `${cleanQty} ${SERVING_UNIT_LABELS[unit]}`;
}

export const ATTENDANCE_STATUSES = [
  'PRESENT',
  'HALF_DAY',
  'ABSENT',
  'CASUAL_LEAVE',
  'SICK_LEAVE',
  'COMP_OFF',
  'UNPAID_LEAVE',
  'WEEK_OFF',
  'HOLIDAY',
] as const;
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];

export const LEAVE_TYPES = ['CASUAL_LEAVE', 'SICK_LEAVE', 'COMP_OFF', 'UNPAID_LEAVE'] as const;
export type LeaveType = (typeof LEAVE_TYPES)[number];

export const LEAVE_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type LeaveStatus = (typeof LEAVE_STATUSES)[number];

export const SALARY_TYPES = ['MONTHLY', 'DAILY'] as const;
export type SalaryType = (typeof SALARY_TYPES)[number];

/** CALENDAR_DAYS: monthly salary / days in month, week-offs paid. FIXED_DAYS: salary / N working days, week-offs unpaid. */
export const SALARY_BASES = ['CALENDAR_DAYS', 'FIXED_DAYS'] as const;
export type SalaryBasis = (typeof SALARY_BASES)[number];

export const PAYROLL_RUN_STATUSES = ['DRAFT', 'LOCKED'] as const;
export type PayrollRunStatus = (typeof PAYROLL_RUN_STATUSES)[number];

export const LABELS: Record<string, string> = {
  DINE_IN: 'Dine-in',
  TAKEAWAY: 'Takeaway',
  GST: 'GST invoice',
  NON_GST: 'Non-GST bill',
  PLACED: 'New order',
  UNPAID: 'Not paid',
  PAID: 'Paid',
  REFUNDED: 'Refunded',
  ONLINE: 'Online',
  COUNTER: 'Counter',
  CASH: 'Cash',
  UPI: 'UPI',
  CARD: 'Card',
  PREPARING: 'Preparing',
  READY: 'Ready',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  PRESENT: 'Present',
  HALF_DAY: 'Half day',
  ABSENT: 'Absent',
  CASUAL_LEAVE: 'Casual leave',
  SICK_LEAVE: 'Sick leave',
  COMP_OFF: 'Comp-off',
  UNPAID_LEAVE: 'Unpaid leave',
  WEEK_OFF: 'Week off',
  HOLIDAY: 'Holiday',
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  OWNER: 'Owner',
  MANAGER: 'Manager',
  CASHIER: 'Cashier',
  CHEF: 'Chef',
  STAFF: 'Staff',
};

export const label = (v: string): string => LABELS[v] ?? v;
