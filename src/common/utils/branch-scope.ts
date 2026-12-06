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
 * Resolves a `?storeId=` query parameter on a read endpoint.
 *
 * `StoreScopeGuard` only validates the `X-Store-Id` header, so a query
 * parameter bypasses it unless every controller re-checks the role. Branch-
 * locked roles (supervisor, pharmacist, cashier, …) always get their own
 * branch, whatever they ask for; cross-branch roles may name one branch or
 * `all` (returned as `null` = every branch).
 */
export function resolveReadStoreScope(
  user: { role?: string | null; storeId?: string | null },
  requested?: string | null,
): string | null {
  const own = user.storeId || null;
  if (!isCrossBranchRole(user.role)) return own;
  if (requested === 'all') return null;
  if (requested && requested !== 'current') return requested;
  return own;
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
