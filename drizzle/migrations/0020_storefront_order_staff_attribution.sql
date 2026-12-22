-- 0020 · Attribute a storefront order to the staff member who placed it.
-- Enables "higher roles see every transaction, individual staff only theirs"
-- on /storefront/orders without matching on customer email alone.
-- Applied by hand (see AGENTS.md): `drizzle-kit migrate` is not safe here.

ALTER TABLE "storefront_order"
  ADD COLUMN IF NOT EXISTS "created_by_staff_id" uuid
  REFERENCES "staff_profile"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "storefront_order_staff_idx"
  ON "storefront_order" ("created_by_staff_id");
