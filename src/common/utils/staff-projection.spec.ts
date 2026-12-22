import { describe, it, expect } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { staffProfile } from '../../database/schema';
import { STAFF_BRIEF_COLUMNS, STAFF_PAYROLL_COLUMNS } from './staff-projection';

/**
 * These two constants are the whole defence for every read path that embeds a
 * person. If someone adds a secret column to one of them, the sales ledger, the
 * expense list, the payroll cycle and the activity feed all start shipping it.
 */
const NEVER_EMBEDDED = [
  'pinHash',
  'pinLength',
  'passwordHash',
  'requiresPinChange',
  'requiresPasswordChange',
  'failedPinAttempts',
  'pinLockedUntil',
  'biometricEnabled',
  'idDocumentUrl',
  'permissionsOverride',
  'basicSalaryPesewas',
  'payrollEnabled',
  'nextOfKinName',
  'nextOfKinPhone',
  'nextOfKinRelationship',
  'createdAt',
  'updatedAt',
];

const briefKeys = Object.keys(STAFF_BRIEF_COLUMNS);
const payrollKeys = Object.keys(STAFF_PAYROLL_COLUMNS);

describe('staff projection allow-lists', () => {
  it('keeps authentication and private data out of the identity brief', () => {
    expect(briefKeys).toEqual(['id', 'firstName', 'lastName', 'role', 'avatarUrl']);
  });

  it('keeps it out of the payslip list too', () => {
    for (const column of NEVER_EMBEDDED) {
      expect(briefKeys, `brief exposes ${column}`).not.toContain(column);
      expect(payrollKeys, `payslip exposes ${column}`).not.toContain(column);
    }
  });

  it('only names columns that exist on staff_profile', () => {
    // A misspelt key would be silently ignored by Drizzle and the screen would
    // read `undefined` instead — so both lists have to match the table.
    const tableColumns = Object.keys(getTableColumns(staffProfile));
    for (const column of [...briefKeys, ...payrollKeys]) {
      expect(tableColumns, `${column} is not a staff_profile column`).toContain(column);
    }
  });

  it('gives the payslip everything the print view reads', () => {
    // web/src/app/(admin)/payroll/components/payslip-view-modal.tsx
    for (const column of [
      'firstName',
      'lastName',
      'role',
      'bankName',
      'bankAccountNumber',
      'mobileMoneyProvider',
      'mobileMoneyNumber',
      'ssnitNumber',
      'tinNumber',
    ]) {
      expect(payrollKeys, `the payslip print view needs ${column}`).toContain(column);
    }
  });
});
