-- 0019 · Customers can sign in to the storefront with a PIN as well as a
-- password. The profile page has always offered "Login PIN"; this is the
-- storage it was promising.
--
-- Mirrors staff_profile.pin_hash / pin_length / failed_pin_attempts /
-- pin_locked_until so both sides hash at bcrypt cost 12 and lock out alike.
-- Applied by hand (see AGENTS.md): `drizzle-kit migrate` is not safe here.

ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "pin_hash" varchar(255);
ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "pin_length" integer;
ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "failed_pin_attempts" integer NOT NULL DEFAULT 0;
ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "pin_locked_until" timestamp with time zone;
