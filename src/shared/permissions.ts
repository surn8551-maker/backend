import type { Role } from './enums';

/**
 * Role → permission policy. The API enforces this on every request (StaffGuard);
 * the web uses it only to hide controls (UX, not security).
 */
export const PERMISSIONS = {
  'orders.view': ['OWNER', 'MANAGER', 'CASHIER', 'CHEF'],
  'orders.payment': ['OWNER', 'MANAGER', 'CASHIER'],
  'orders.kitchen': ['OWNER', 'MANAGER', 'CHEF'],
  'orders.cancel': ['OWNER', 'MANAGER'],
  /** Only the owner can issue refunds on paid orders. */
  'orders.refund': ['OWNER'],
  /** Create branches and see every branch together. */
  'branches.manage': ['OWNER'],
  'menu.manage': ['OWNER', 'MANAGER'],
  'tables.manage': ['OWNER', 'MANAGER'],
  'settings.manage': ['OWNER'],
  'customers.view': ['OWNER', 'MANAGER'],
  'customers.export': ['OWNER'],
  'reports.view': ['OWNER', 'MANAGER'],
  'employees.manage': ['OWNER', 'MANAGER'],
  'attendance.manage': ['OWNER', 'MANAGER'],
  'leave.approve': ['OWNER', 'MANAGER'],
  /** Salary figures, payroll policy and payroll runs. */
  'payroll.manage': ['OWNER'],
  /** WhatsApp campaigns, audiences and the connection to the marketing tool. */
  'marketing.manage': ['OWNER'],
  /** API keys for external tools (WhatsApp marketing tool). */
  'integrations.manage': ['OWNER'],
  /** Cashiers are excluded: the owner records attendance and leave. */
  'self.service': ['OWNER', 'MANAGER', 'CHEF', 'STAFF'],
} as const satisfies Record<string, readonly Role[]>;

/** Only these roles may have a login; other employees exist for attendance and salary only. */
export const LOGIN_ROLES: readonly Role[] = ['OWNER', 'MANAGER', 'CASHIER', 'CHEF'];

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role | undefined | null, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
