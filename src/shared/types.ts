import type {
  AttendanceStatus,
  BillType,
  LeaveStatus,
  LeaveType,
  OfferType,
  OrderStatus,
  OrderType,
  PaymentChannel,
  PaymentMethod,
  PaymentStatus,
  PayrollRunStatus,
  Role,
  SalaryType,
  ServingUnit,
} from './enums';
import type { PayrollPolicy } from './payroll';

/** Response contracts returned by the API (JSON; dates are ISO strings). */

export interface ApiErrorBody {
  statusCode: number;
  code: string;
  message: string;
  fieldErrors?: Record<string, string[]>;
  retryAfterSeconds?: number;
  requestId?: string;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface TodayCollectionSummary {
  paidCount: number;
  paidTotalPaise: number;
  refundedCount: number;
  refundedTotalPaise: number;
  byMethod: Record<PaymentMethod, { count: number; totalPaise: number }>;
}

export interface BranchRef {
  id: string;
  code: string;
  name: string;
}

export interface PublicBranchDto extends BranchRef {
  address: string;
  isMain: boolean;
}

export interface BranchDto extends BranchRef {
  address: string;
  phone: string;
  gstin: string | null;
  fssaiNo: string | null;
  gstEnabled: boolean;
  isMain: boolean;
  active: boolean;
  loginEmail?: string | null;
}

export interface CouponDto {
  id: string;
  code: string;
  type: OfferType;
  value: number;
  maxDiscountPaise: number | null;
  minOrderPaise: number;
  itemIds: string[];
  categoryIds: string[];
  branchId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  usageLimit: number | null;
  perCustomerLimit: number | null;
  active: boolean;
  /** Orders currently using it (cancelled, refunded and abandoned orders excluded). */
  used: number;
}

export interface PublicSettings {
  branch: BranchRef & { active: boolean; isMain: boolean };
  shopName: string;
  address: string;
  phone: string;
  gstin: string | null;
  fssaiNo: string | null;
  gstEnabled: boolean;
  gstRateBp: number;
  allowNonGstBill: boolean;
  paymentMode: 'counter' | 'mock' | 'razorpay';
}

export interface RazorpayOrderDto {
  keyId: string;
  razorpayOrderId: string;
  amountPaise: number;
  currency: 'INR';
  orderId: string;
  orderNo: number;
  customerName: string | null;
  customerPhone: string;
  customerEmail: string | null;
  shopName: string;
}

export interface Settings extends PublicSettings {
  sacCode: string;
  /** Extra line printed at the bottom of every bill (e.g. timings, offers). */
  billFooter: string;
}

export interface MenuItemVariantDto {
  id: string;
  quantity: number;
  unit: ServingUnit;
  label: string;
  pricePaise: number;
  sortOrder: number;
  available: boolean;
  /** Price after the best live offer for this variant. */
  offerPricePaise?: number | null;
}

export interface MenuItemDto {
  id: string;
  categoryId: string;
  branchId?: string | null;
  name: string;
  description: string | null;
  pricePaise: number;
  isVeg: boolean;
  available: boolean;
  imageUrl: string | null;
  sortOrder: number;
  /** Main-branch price, when this row shows another branch that has its own price. */
  mainPricePaise?: number | null;
  /** Price after the best live offer. */
  offerPricePaise?: number | null;
  offerName?: string | null;
  /** Optional serving-size variants (empty/omitted = single-price item). */
  variants?: MenuItemVariantDto[];
}

export interface CategoryDto {
  id: string;
  branchId?: string | null;
  name: string;
  sortOrder: number;
  active: boolean;
  items: MenuItemDto[];
}

export interface PublicMenu {
  categories: CategoryDto[];
  generatedAt: string;
}

export interface OfferDto {
  id: string;
  branchId: string | null;
  name: string;
  type: OfferType;
  value: number;
  itemId: string | null;
  categoryId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  active: boolean;
}

export interface TableDto {
  id: string;
  label: string;
  token: string;
  active: boolean;
}

export interface CustomerDto {
  id: string;
  phone: string;
  name: string | null;
  gstin: string | null;
  createdAt: string;
  lastSeenAt: string;
  orderCount?: number;
  totalSpentPaise?: number;
  onlinePaidPaise?: number;
  counterPaidPaise?: number;
  marketingOptIn?: boolean;
}

export interface OrderLineDto {
  id: string;
  menuItemId: string | null;
  variantId?: string | null;
  variantLabel?: string | null;
  name: string;
  qty: number;
  unitPricePaise: number;
  discountPaise: number;
  lineTotalPaise: number;
  /** This line's share of an item-level coupon. */
  couponDiscountPaise: number;
}

export interface OrderDto {
  id: string;
  branch: BranchRef;
  couponCode: string | null;
  /** Part of discountPaise that came from the coupon. */
  couponDiscountPaise: number;
  orderNo: number;
  type: OrderType;
  status: OrderStatus;
  billType: BillType;
  tableLabel: string | null;
  customerName: string | null;
  customerPhone: string;
  customerGstin: string | null;
  note: string | null;
  subtotalPaise: number;
  discountPaise: number;
  taxablePaise: number;
  gstRateBp: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  paymentStatus: PaymentStatus;
  paymentMethod: PaymentMethod | null;
  paymentChannel?: PaymentChannel | null;
  /** When a printer device claimed this order for auto-printing. */
  printedAt: string | null;
  receiptSentAt?: string | null;
  invoiceNumber: string | null;
  billToken: string | null;
  cancelReason: string | null;
  createdAt: string;
  paidAt: string | null;
  refundedAt: string | null;
  readyAt: string | null;
  completedAt: string | null;
  items: OrderLineDto[];
}

export interface QuoteDto {
  couponCode: string | null;
  couponDiscountPaise: number;
  billType: BillType;
  subtotalPaise: number;
  discountPaise: number;
  taxablePaise: number;
  gstRateBp: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  lines: { menuItemId: string; variantId?: string | null; variantLabel?: string | null; name: string; qty: number; lineSubtotalPaise: number; lineTotalPaise: number; couponDiscountPaise: number; offerName: string | null }[];
}

export interface BillDto {
  shop: Settings;
  order: OrderDto;
}

export interface StaffMe {
  id: string;
  name: string;
  role: Role;
  username: string;
  /** Single branch (null = all branches for owner, or when assigned to multiple). */
  branch: BranchRef | null;
  /** Authorised active branches for non-owner staff; empty for owner (who accesses all branches). */
  branches: BranchRef[];
  isDeveloper?: boolean;
}

export interface CustomerMe {
  id: string;
  phone: string;
  email?: string | null;
  name: string | null;
  gstin: string | null;
  marketingOptIn: boolean;
  checkoutVerified?: boolean;
}

export interface EmployeeDto {
  id: string;
  branchId: string | null;
  branchIds: string[];
  name: string;
  phone: string;
  designation: string;
  role: Role;
  /** Salary fields are null unless the viewer has payroll.manage. */
  salaryType: SalaryType | null;
  monthlySalaryPaise: number | null;
  dailyRatePaise: number | null;
  joinDate: string;
  exitDate: string | null;
  active: boolean;
  username: string | null;
  email?: string | null;
  hasLogin: boolean;
}

export interface AttendanceDto {
  id: string;
  employeeId: string;
  date: string;
  status: AttendanceStatus;
  checkInAt: string | null;
  checkOutAt: string | null;
  note: string | null;
  source: 'SELF' | 'ADMIN' | 'LEAVE';
}

export interface LeaveRequestDto {
  id: string;
  employeeId: string;
  employeeName: string;
  type: LeaveType;
  fromDate: string;
  toDate: string;
  days: number;
  reason: string;
  status: LeaveStatus;
  decisionNote: string | null;
  createdAt: string;
}

export interface CompOffCreditDto {
  id: string;
  employeeId: string;
  employeeName: string;
  earnedDate: string;
  expiresOn: string;
  usedOn: string | null;
  note: string;
}

export interface HolidayDto {
  id: string;
  date: string;
  name: string;
}

export type PayrollPolicyDto = PayrollPolicy;

export interface PayslipDto {
  id: string;
  employeeId: string;
  employeeName: string;
  payableDays: number;
  grossPaise: number;
  adjustmentsPaise: number;
  netPaise: number;
  breakdown: {
    daysInMonth: number;
    employedDays: number;
    divisorDays: number;
    counts: Record<string, number>;
    salaryType: SalaryType;
    monthlySalaryPaise: number;
    dailyRatePaise: number;
  };
  adjustments: { id: string; label: string; amountPaise: number }[];
}

export interface PayrollRunDto {
  id: string;
  month: string;
  status: PayrollRunStatus;
  createdAt: string;
  lockedAt: string | null;
  totalNetPaise: number;
  payslips?: PayslipDto[];
}

export interface SalesReportDto {
  from: string;
  to: string;
  orders: number;
  cancelled: number;
  byBillType: Record<BillType, { orders: number; taxablePaise: number; gstPaise: number; totalPaise: number }>;
  byType: Record<OrderType, number>;
  totalPaise: number;
  /** Placed, not cancelled, payment not yet recorded. */
  unpaidOrders: number;
  unpaidPaise: number;
  refundedOrders: number;
  refundedPaise: number;
  topItems: { name: string; qty: number; totalPaise: number }[];
}

export interface SalesDashboardMetrics {
  orders: number;
  grossPaise: number;
  discountPaise: number;
  netPaise: number;
  gstPaise: number;
  totalPaise: number;
  refundedOrders: number;
  refundedPaise: number;
  unpaidOrders: number;
  unpaidPaise: number;
  counterCashOrders: number;
  counterCashPaise: number;
  counterUpiOrders: number;
  counterUpiPaise: number;
  counterCardOrders: number;
  counterCardPaise: number;
  onlineOrders: number;
  onlinePaise: number;
}

export interface BranchSalesRow extends SalesDashboardMetrics {
  branchId: string;
  branchCode: string;
  branchName: string;
  isMain: boolean;
  active: boolean;
}

export interface HourlySalesRow extends SalesDashboardMetrics {
  hour: number;
}

export interface EodSalesRow extends SalesDashboardMetrics {
  date: string;
}

export interface SalesDashboardDto {
  from: string;
  to: string;
  hour: number | null;
  generatedAt: string;
  summary: SalesDashboardMetrics;
  branches: BranchSalesRow[];
  hourly: HourlySalesRow[];
  eod: EodSalesRow[];
}

/** Sales analytics for a date range (paid orders only; refunded/cancelled excluded). Money in paise, incl. GST. */
export interface AnalyticsTotals {
  orders: number;
  salesPaise: number;
  itemsSold: number;
  avgOrderPaise: number;
}

export interface AnalyticsDto {
  from: string;
  to: string;
  /** 'day' for ranges up to 92 days, otherwise 'month'. */
  bucket: 'day' | 'month';
  totals: AnalyticsTotals;
  /** Same-length period immediately before `from`, for deltas. */
  previous: AnalyticsTotals;
  series: { key: string; orders: number; salesPaise: number; itemsSold: number }[];
  products: { menuItemId: string | null; name: string; category: string; qty: number; salesPaise: number; orders: number }[];
  categories: { name: string; qty: number; salesPaise: number }[];
  /** Orders per hour of day (IST), index 0–23. */
  byHour: number[];
  /** Orders per weekday, index 0 = Sunday. */
  byWeekday: number[];
  byType: { DINE_IN: number; TAKEAWAY: number };
  byBillType: { GST: number; NON_GST: number };
  /** Active menu items with no sales in the range. */
  notSold: { menuItemId: string; name: string; category: string }[];
}
