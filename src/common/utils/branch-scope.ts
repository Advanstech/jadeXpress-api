/**
 * Roles that may operate across branches (switch the active branch, assign staff
 * to any branch, view network-wide data). Every other role is locked to the
 * single branch (`staff_profile.store_id`) they are assigned to.
 */
export const CROSS_BRANCH_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'manager',
  'root',
  'super_admin',
]);

export function isCrossBranchRole(role?: string | null): boolean {
  return CROSS_BRANCH_ROLES.has((role || '').toLowerCase());
}

/**
 * Roles that may see every staff member's work in the branch — the sales
 * ledger, refund requests and any other per-staff list. Everyone below this
 * line only ever reads the rows they created themselves.
 *
 * Same cut-off as the web POS sales history ("All store transactions" vs
 * "Your sales only") and the EOD shift list, so the phone and the till agree.
 */
export const ALL_STAFF_VIEW_ROLES: ReadonlySet<string> = new Set([
  'supervisor',
  'manager',
  'head_pharmacist',
  'owner',
  'root',
  'super_admin',
]);

export function canViewAllStaffWork(role?: string | null): boolean {
  return ALL_STAFF_VIEW_ROLES.has((role || '').toLowerCase());
}
