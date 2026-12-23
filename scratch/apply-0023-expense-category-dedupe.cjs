#!/usr/bin/env node
/**
 * Applies drizzle/migrations/0023_expense_category_dedupe.sql to the shared Neon
 * database: collapses the 5x-repeated org-wide expense categories (the seed's
 * `ON CONFLICT DO NOTHING` had no unique constraint to conflict on), repoints
 * any expense/budget that referenced a dropped duplicate, and adds the two
 * partial unique indexes that make the seed idempotent from now on.
 *
 *   node scratch/apply-0023-expense-category-dedupe.cjs [--check]
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const REPOINT = (table) => `
  WITH ranked AS (
    SELECT id,
           first_value(id) OVER (
             PARTITION BY coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid),
                          lower(btrim(name))
             ORDER BY created_at, id
           ) AS keeper_id
    FROM "expense_categories"
  )
  UPDATE "${table}" t
  SET "category_id" = r.keeper_id
  FROM ranked r
  WHERE t."category_id" = r.id AND r.id <> r.keeper_id`;

const DELETE_DUPES = `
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
  WHERE ec.id = r.id AND r.id <> r.keeper_id`;

const INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS "expense_categories_org_name_unique"
     ON "expense_categories" (lower(btrim(name)))
     WHERE store_id IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "expense_categories_store_name_unique"
     ON "expense_categories" (store_id, lower(btrim(name)))
     WHERE store_id IS NOT NULL`,
];

function readEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return env;
}

async function snapshot(client) {
  const { rows: [{ count }] } = await client.query(`select count(*)::int as count from "expense_categories"`);
  const { rows: dupes } = await client.query(`
    select count(*)::int as count from (
      select 1 from "expense_categories"
      group by coalesce(store_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(btrim(name))
      having count(*) > 1
    ) d`);
  const { rows: indexes } = await client.query(`
    select indexname from pg_indexes
     where tablename = 'expense_categories'
       and indexname in ('expense_categories_org_name_unique', 'expense_categories_store_name_unique')
     order by indexname`);
  return { count, duplicateGroups: dupes[0].count, indexes: indexes.map((r) => r.indexname) };
}

(async () => {
  const client = new Client({ connectionString: readEnv().DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const before = await snapshot(client);
    console.log(`before: ${before.count} rows, ${before.duplicateGroups} duplicate name groups, indexes=[${before.indexes.join(', ')}]`);

    if (!process.argv.includes('--check')) {
      await client.query('begin');
      try {
        for (const table of ['expense', 'budget']) {
          const res = await client.query(REPOINT(table));
          console.log(`repointed ${res.rowCount} ${table} row(s)`);
        }
        const del = await client.query(DELETE_DUPES);
        console.log(`deleted ${del.rowCount} duplicate category row(s)`);
        for (const sql of INDEXES) await client.query(sql);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw err;
      }
    }

    const after = await snapshot(client);
    console.log(`after: ${after.count} rows, ${after.duplicateGroups} duplicate name groups, indexes=[${after.indexes.join(', ')}]`);
    if (after.duplicateGroups !== 0) throw new Error('Duplicate expense categories remain');
    if (process.argv.includes('--check') && after.indexes.length !== 2) {
      throw new Error('0023 indexes are not in place');
    }
    if (!process.argv.includes('--check') && after.indexes.length !== 2) {
      throw new Error('0023 indexes were not created');
    }
    console.log(process.argv.includes('--check') ? '0023 check ok.' : '0023 applied.');
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
