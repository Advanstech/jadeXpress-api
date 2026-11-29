import { describe, expect, it } from 'vitest';
import { canViewAllStaffWork, isCrossBranchRole } from './branch-scope';

describe('canViewAllStaffWork', () => {
  it.each([
    'manager',
    'supervisor',
    'head_pharmacist',
    'owner',
    'root',
    'super_admin',
  ])('lets %s read every staff member’s work', (role) => {
    expect(canViewAllStaffWork(role)).toBe(true);
  });

  it.each(['cashier', 'pharmacist', 'chemical', 'stock_officer', ''])(
    'keeps %s on their own rows',
    (role) => {
      expect(canViewAllStaffWork(role)).toBe(false);
    },
  );

  it('is case-insensitive and tolerant of missing roles', () => {
    expect(canViewAllStaffWork('MANAGER')).toBe(true);
    expect(canViewAllStaffWork('Super_Admin')).toBe(true);
    expect(canViewAllStaffWork(undefined)).toBe(false);
    expect(canViewAllStaffWork(null)).toBe(false);
  });
});

describe('isCrossBranchRole', () => {
  it('only lets owner-level roles move between branches', () => {
    expect(isCrossBranchRole('owner')).toBe(true);
    expect(isCrossBranchRole('super_admin')).toBe(true);
    expect(isCrossBranchRole('manager')).toBe(true);
    expect(isCrossBranchRole('supervisor')).toBe(false);
    expect(isCrossBranchRole('cashier')).toBe(false);
  });
});