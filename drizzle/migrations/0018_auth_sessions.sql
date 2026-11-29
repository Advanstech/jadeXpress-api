-- 0018 · Auth intelligence: session families for refresh tokens, and the PIN
-- digit count so a phone can auto-submit after 4 or 6 digits.
--
-- Applied by hand (see AGENTS.md): `drizzle-kit migrate` is not safe here.

ALTER TABLE "staff_profile" ADD COLUMN IF NOT EXISTS "pin_length" integer;

ALTER TABLE "refresh_token" ADD COLUMN IF NOT EXISTS "family_id" uuid;
ALTER TABLE "refresh_token" ADD COLUMN IF NOT EXISTS "rotated_from" uuid;
ALTER TABLE "refresh_token" ADD COLUMN IF NOT EXISTS "user_agent" text;
ALTER TABLE "refresh_token" ADD COLUMN IF NOT EXISTS "ip_address" text;
ALTER TABLE "refresh_token" ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone;

-- Existing rows become their own single-token family.
UPDATE "refresh_token" SET "family_id" = "id" WHERE "family_id" IS NULL;

CREATE INDEX IF NOT EXISTS "refresh_token_family_idx" ON "refresh_token" ("family_id");
CREATE INDEX IF NOT EXISTS "refresh_token_staff_live_idx"
  ON "refresh_token" ("staff_id") WHERE "revoked_at" IS NULL;