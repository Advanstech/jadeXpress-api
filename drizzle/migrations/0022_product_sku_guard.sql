-- 0022 · SKU integrity guard.
--
-- Audit 2026-12-22: every product in the live catalogue (689/689) already
-- carries a non-empty, trimmed, upper-case, unique SKU, so this migration is
-- a no-op on existing data. It makes the invariant structural so a product
-- can never be stored without a usable code again:
--
--   1. Backfill any blank/legacy NULL SKU from the product id (deterministic,
--      collision-free because ids are unique). No-op on the audited DB.
--   2. Reject blank SKUs at the database level (the API also auto-generates
--      NAME8CH-XXXX-YYYY when a caller omits sku or sends it blank).
--   3. Enforce case-insensitive uniqueness so "vit-c" can never sit beside
--      "VIT-C" (the API normalises SKUs to upper case before writing).
--
-- Applied by hand (see AGENTS.md — drizzle-kit migrate is not safe here).
--> statement-breakpoint
UPDATE "product"
SET "sku" = "id"::text
WHERE "sku" IS NULL OR btrim("sku") = '';
--> statement-breakpoint
ALTER TABLE "product"
  ADD CONSTRAINT "product_sku_not_blank" CHECK (btrim("sku") <> '');
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "product_sku_upper_unique"
  ON "product" (upper(btrim("sku")));
