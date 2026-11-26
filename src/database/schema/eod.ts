/**
 * End-of-Day Reconciliation
 * One record per store per business date.
 * Created at initEod, updated at closeEod.
 */
import {
  pgTable,
  uuid,
  varchar,
  integer,
  boolean,
  timestamp,
  date,
  text,
  jsonb,
  index,
  unique,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { stores } from './organisation';
import { staffProfile } from './staff';

export const eodStatusEnum = ['in_progress', 'pending_approval', 'completed', 'rejected', 'discrepancy'] as const;

export const eodRecords = pgTable(
  'eod_record',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    storeId: uuid('store_id').notNull().references(() => stores.id),
    businessDate: date('business_date').notNull(),
    status: varchar('status', { length: 30 }).notNull().default('in_progress'),

    // Who activated the day
    initiatedById: uuid('initiated_by_id').references(() => staffProfile.id),

    // System-computed totals (populated at initEod)
    systemCashTotal: integer('system_cash_total').notNull().default(0),
    systemMomoTotal: integer('system_momo_total').notNull().default(0),
    systemCardTotal: integer('system_card_total').notNull().default(0),
    systemTotal: integer('system_total').notNull().default(0),
    systemSaleCount: integer('system_sale_count').notNull().default(0),
    systemRefundTotal: integer('system_refund_total').notNull().default(0),
    systemExpenseTotal: integer('system_expense_total').notNull().default(0),

    // Opening float (from the shift)
    openingFloat: integer('opening_float').notNull().default(0),

    // Physical count (populated at closeEod)
    physicalCashCount: integer('physical_cash_count').notNull().default(0),
    denominations: jsonb('denominations')
      .$type<Array<{ denom: number; count: number; total: number }>>()
      .default([]),
    momoConfirmed: integer('momo_confirmed').notNull().default(0),

    // Card terminal settlement (populated at closeEod). Card takings happen on
    // a physical bank terminal outside this app, so the card total is
    // self-attested. Null = never reconciled, which is different from "zero".
    terminalConfirmed: integer('terminal_confirmed'),
    terminalVariance: integer('terminal_variance'),
    terminalReportRef: varchar('terminal_report_ref', { length: 100 }),

    // Variances
    cashVariance: integer('cash_variance').notNull().default(0),
    momoVariance: integer('momo_variance').notNull().default(0),
    varianceNotes: text('variance_notes'),

    closedById: uuid('closed_by_id').references(() => staffProfile.id),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    approvedById: uuid('approved_by_id').references(() => staffProfile.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique('eod_store_date_unique').on(t.storeId, t.businessDate),
    index('eod_store_date_idx').on(t.storeId, t.businessDate),
  ],
);

export const eodRecordsRelations = relations(eodRecords, ({ one }) => ({
  store: one(stores, { fields: [eodRecords.storeId], references: [stores.id] }),
  initiatedBy: one(staffProfile, { fields: [eodRecords.initiatedById], references: [staffProfile.id] }),
  closedBy: one(staffProfile, { fields: [eodRecords.closedById], references: [staffProfile.id] }),
  approvedBy: one(staffProfile, { fields: [eodRecords.approvedById], references: [staffProfile.id] }),
}));

/**
 * Per-staff shift reconciliation.
 * One record per staff member per business date — activated on login,
 * closed by the cashier, approved by a manager. Shifts still open at
 * 23:55+ (or from past dates) are auto-closed into pending_approval.
 */
export const eodShifts = pgTable(
  'eod_shift',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    storeId: uuid('store_id').notNull().references(() => stores.id),
    staffId: uuid('staff_id').notNull().references(() => staffProfile.id),
    businessDate: date('business_date').notNull(),
    status: varchar('status', { length: 30 }).notNull().default('in_progress'),

    // System-computed totals for THIS staff member (live-recomputed at close)
    systemCashTotal: integer('system_cash_total').notNull().default(0),
    systemMomoTotal: integer('system_momo_total').notNull().default(0),
    systemCardTotal: integer('system_card_total').notNull().default(0),
    systemTotal: integer('system_total').notNull().default(0),
    systemSaleCount: integer('system_sale_count').notNull().default(0),
    systemRefundTotal: integer('system_refund_total').notNull().default(0),

    // Physical count
    physicalCashCount: integer('physical_cash_count').notNull().default(0),
    denominations: jsonb('denominations')
      .$type<Array<{ denom: number; count: number; total: number }>>()
      .default([]),
    momoConfirmed: integer('momo_confirmed').notNull().default(0),

    cashVariance: integer('cash_variance').notNull().default(0),
    momoVariance: integer('momo_variance').notNull().default(0),
    varianceNotes: text('variance_notes'),

    autoClosed: boolean('auto_closed').notNull().default(false),

    openedAt: timestamp('opened_at', { withTimezone: true }).defaultNow().notNull(),
    closedById: uuid('closed_by_id').references(() => staffProfile.id),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    approvedById: uuid('approved_by_id').references(() => staffProfile.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique('eod_shift_store_staff_date_unique').on(t.storeId, t.staffId, t.businessDate),
    index('eod_shift_store_date_idx').on(t.storeId, t.businessDate),
    index('eod_shift_staff_idx').on(t.staffId, t.businessDate),
    index('eod_shift_status_idx').on(t.storeId, t.status),
  ],
);

export const eodShiftsRelations = relations(eodShifts, ({ one }) => ({
  store: one(stores, { fields: [eodShifts.storeId], references: [stores.id] }),
  staff: one(staffProfile, { fields: [eodShifts.staffId], references: [staffProfile.id] }),
  closedBy: one(staffProfile, { fields: [eodShifts.closedById], references: [staffProfile.id] }),
  approvedBy: one(staffProfile, { fields: [eodShifts.approvedById], references: [staffProfile.id] }),
}));
