import type { Role } from './enums';

/**
 * Role → permission policy. The API enforces this on every request (StaffGuard);
 * the web uses it only to hide controls (UX, not security).
 */
export const PERMISSIONS = {
  'orders.view': ['OWNER', 'CASHIER'],
  'orders.payment': ['OWNER', 'CASHIER'],
  'orders.kitchen': ['OWNER'],
  'orders.cancel': ['OWNER'],
  /** Only the owner can issue refunds on paid orders. */
  'orders.refund': ['OWNER'],
  /** Create branches and see every branch together. */
  'branches.manage': ['OWNER'],
  'menu.manage': ['OWNER'],
  'tables.manage': ['OWNER'],
  'settings.manage': ['OWNER'],
  'customers.view': ['OWNER'],
  'customers.export': ['OWNER'],
  'reports.view': ['OWNER'],
  'employees.manage': ['OWNER'],
  'attendance.manage': ['OWNER'],
  'leave.approve': ['OWNER'],
  /** Salary figures, payroll policy and payroll runs. */
  'payroll.manage': ['OWNER'],
  /** WhatsApp campaigns, audiences and the connection to the marketing tool. */
  'marketing.manage': ['OWNER'],
  /** API keys for external tools (WhatsApp marketing tool). */
  'integrations.manage': ['OWNER'],
  /** Owner manages all attendance and leave. */
  'self.service': ['OWNER'],
} as const satisfies Record<string, readonly Role[]>;

/** Only OWNER and CASHIER may have a login; Manager, Chef and Staff exist for attendance and salary only. */
export const LOGIN_ROLES: readonly Role[] = ['OWNER', 'CASHIER'];

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role | undefined | null, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
