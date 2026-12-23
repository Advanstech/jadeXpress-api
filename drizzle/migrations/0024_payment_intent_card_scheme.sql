-- 0024 · Card network (brand) captured from the gateway on card payments.
--
-- N-Genius reports `paymentCards[0].cardScheme` (e.g. VISA / MASTERCARD) on
-- the reporting API. We were reading and discarding it, so the tender mix
-- could not tell Visa from Mastercard for gateway-collected card payments.
-- Stored uppercase, nullable: manual/terminal POS card slips carry no brand.
--
-- Applied by hand (see AGENTS.md — drizzle-kit migrate is not safe here).
--> statement-breakpoint
ALTER TABLE "payment_intent"
  ADD COLUMN IF NOT EXISTS "card_scheme" varchar(30);
