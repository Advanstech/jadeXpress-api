-- Card terminal reconciliation for the store day close.
-- Card takings happen on a physical bank terminal outside this app, so the
-- bank's settlement/Z-report total is entered by the cashier at close.
-- Nullable on purpose: null means "never reconciled", not "reconciled to zero".
ALTER TABLE eod_record ADD COLUMN IF NOT EXISTS terminal_confirmed integer;
ALTER TABLE eod_record ADD COLUMN IF NOT EXISTS terminal_variance integer;
ALTER TABLE eod_record ADD COLUMN IF NOT EXISTS terminal_report_ref varchar(100);
