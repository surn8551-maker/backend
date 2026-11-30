import type { Role } from './enums';

/**
 * Role → permission policy. The API enforces this on every request (StaffGuard);
 * the web uses it only to hide controls (UX, not security).
 */
export const PERMISSIONS = {
  'orders.view': ['OWNER', 'MANAGER', 'CASHIER'],
  'orders.payment': ['OWNER', 'MANAGER', 'CASHIER'],
  'orders.kitchen': ['OWNER', 'MANAGER'],
  'orders.cancel': ['OWNER', 'MANAGER'],
  'orders.refund': ['OWNER', 'MANAGER'],
  /** Create branches and see every branch together. */
  'branches.manage': ['OWNER'],
  /** View menu, toggle sold-out availability, prices, offers, coupons & branch items. */
  'menu.manage': ['OWNER', 'MANAGER'],
  'menu.edit': ['OWNER', 'MANAGER'],
  'tables.manage': ['OWNER'],
  'qr.view': ['OWNER', 'MANAGER'],
  /** Global shop settings (shopName, gstRateBp, sacCode, billFooter). Branch GST switch also allows MANAGER. */
  'settings.manage': ['OWNER'],
  'customers.view': ['OWNER', 'MANAGER'],
  'customers.export': ['OWNER'],
  'reports.view': ['OWNER', 'MANAGER'],
  'employees.manage': ['OWNER', 'MANAGER'],
  'attendance.manage': ['OWNER', 'MANAGER'],
  'leave.approve': ['OWNER', 'MANAGER'],
  'payroll.manage': ['OWNER', 'MANAGER'],
  /** WhatsApp campaigns, audiences and the connection to the marketing tool. */
  'marketing.manage': ['OWNER'],
  /** API keys for external tools (WhatsApp marketing tool). */
  'integrations.manage': ['OWNER'],
  'self.service': ['OWNER'],
} as const satisfies Record<string, readonly Role[]>;

/** Only OWNER, MANAGER and CASHIER may have a login; Chef and Staff exist for attendance and salary only. */
export const LOGIN_ROLES: readonly Role[] = ['OWNER', 'MANAGER', 'CASHIER'];

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role | undefined | null, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
