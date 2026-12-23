-- 0023 · Expense category dedupe + uniqueness guard.
--
-- Audit 2026-12-23: `expense_categories` held 50 rows — the 10 org-wide
-- defaults from scripts/seed.mjs, each copied 5 times. The seed inserts with
-- `ON CONFLICT DO NOTHING` but the table had no unique constraint on the
-- name, so every re-run appended another full set. No `expense` or `budget`
-- row referenced any duplicate at audit time; references are still repointed
-- below so this is safe on any database that does.
--> statement-breakpoint
-- 1. Repoint expenses that point at a duplicate onto the keeper row.
WITH ranked AS (
  SELECT id,
         first_value(id) OVER (
           PARTITION BY coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
                        lower(btrim(name))
           ORDER BY created_at, id
         ) AS keeper_id
  FROM "expense_categories"
)
UPDATE "expense" e
SET "category_id" = r.keeper_id
FROM ranked r
WHERE e."category_id" = r.id AND r.id <> r.keeper_id;
--> statement-breakpoint
-- 2. Same for budgets.
WITH ranked AS (
  SELECT id,
         first_value(id) OVER (
           PARTITION BY coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
                        lower(btrim(name))
           ORDER BY created_at, id
         ) AS keeper_id
  FROM "expense_categories"
)
UPDATE "budget" b
SET "category_id" = r.keeper_id
FROM ranked r
WHERE b."category_id" = r.id AND r.id <> r.keeper_id;
--> statement-breakpoint
-- 3. Delete the duplicates (everything that is not its partition's keeper).
WITH ranked AS (
  SELECT id,
         first_value(id) OVER (
           PARTITION BY coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
                        lower(btrim(name))
           ORDER BY created_at, id
         ) AS keeper_id
  FROM "expense_categories"
)
DELETE FROM "expense_categories" ec
USING ranked r
WHERE ec.id = r.id AND r.id <> r.keeper_id;
--> statement-breakpoint
-- 4. Make the seed (and the API) idempotent: one org-wide row per name, and
--    one row per name inside any one branch. Partial indexes because
--    store_id IS NULL is the org-wide scope (NULLs are distinct in a plain
--    unique index).
CREATE UNIQUE INDEX IF NOT EXISTS "expense_categories_org_name_unique"
  ON "expense_categories" (lower(btrim(name)))
  WHERE store_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "expense_categories_store_name_unique"
  ON "expense_categories" (store_id, lower(btrim(name)))
  WHERE store_id IS NOT NULL;
