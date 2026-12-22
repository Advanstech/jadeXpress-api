-- 0021 · One live low/out-of-stock alert per product, store and type.
-- StockAlertsService is idempotent, but two concurrent evaluators (e.g. two
-- tills selling the last units in the same branch) could still both insert.
-- A partial unique index makes the database the arbiter. Expiry alerts are
-- scoped per batch, so they stay out of this index.
-- Applied by hand (see AGENTS.md): `drizzle-kit migrate` is not safe here.

CREATE UNIQUE INDEX IF NOT EXISTS "stock_alert_active_unique_idx"
  ON "stock_alert" ("product_id", "store_id", "type")
  WHERE "is_dismissed" = false AND "type" IN ('low_stock', 'out_of_stock');
