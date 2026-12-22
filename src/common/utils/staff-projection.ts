/**
 * Which columns of `staff_profile` may travel inside an embedded relation.
 *
 * The table mixes identity with secrets and private data: PIN and password
 * hashes, the PIN lock counters, permission overrides, the ID document, the
 * default salary, SSNIT/TIN, bank and mobile-money numbers, next of kin. So
 * `with: { staff: true }` — or a mapped row that spreads the relation — ships
 * all of it to every device that can open the screen. That is how the expense
 * list, the payroll cycle and the activity feed used to work.
 *
 * Every read path that embeds a person now names what it needs. Drizzle treats
 * a nested `columns` object as a pick-list (verified against the live driver:
 * the result carries exactly the keys listed), so a column added to the table
 * later cannot leak through one of these constants by accident.
 */

/** Who did the thing: a name, a role, a face. Nothing else. */
export const STAFF_BRIEF_COLUMNS = {
  id: true,
  firstName: true,
  lastName: true,
  role: true,
  avatarUrl: true,
} as const;

export type StaffBrief = {
  id: string;
  firstName: string;
  lastName: string;
  role: string;
  avatarUrl: string | null;
};

/**
 * The payslip print view needs the brief plus the account the money goes to and
 * the statutory numbers a Ghanaian payslip must carry. Still no authentication,
 * permission, ID-document, default-salary or next-of-kin columns: a payslip has
 * no use for them, and the cycle response is readable by every manager in the
 * branch — not only the one who runs payroll.
 */
export const STAFF_PAYROLL_COLUMNS = {
  ...STAFF_BRIEF_COLUMNS,
  email: true,
  phone: true,
  employmentType: true,
  employmentDate: true,
  ssnitNumber: true,
  tinNumber: true,
  bankName: true,
  bankAccountName: true,
  bankAccountNumber: true,
  bankBranch: true,
  mobileMoneyProvider: true,
  mobileMoneyNumber: true,
} as const;
