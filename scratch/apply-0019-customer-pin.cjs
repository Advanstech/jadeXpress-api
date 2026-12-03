#!/usr/bin/env node
/**
 * Applies drizzle/migrations/0019_customer_pin.sql to the shared Neon database.
 *
 * `scripts/migrate.mjs` is not usable here: it picks files[0] (0000_…) and drops
 * any statement whose chunk begins with a `--` comment. Each DDL statement is
 * therefore run explicitly, and the columns are verified afterwards.
 *
 *   node scratch/apply-0019-customer-pin.cjs [--check]
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const STATEMENTS = [
  `ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "pin_hash" varchar(255)`,
  `ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "pin_length" integer`,
  `ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "failed_pin_attempts" integer NOT NULL DEFAULT 0`,
  `ALTER TABLE "customer" ADD COLUMN IF NOT EXISTS "pin_locked_until" timestamp with time zone`,
];
const EXPECTED = ['pin_hash', 'pin_length', 'failed_pin_attempts', 'pin_locked_until'];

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

async function columns(client) {
  const { rows } = await client.query(
    `select column_name, data_type, is_nullable, column_default
       from information_schema.columns
      where table_name = 'customer'
        and column_name = any($1)
      order by column_name`,
    [EXPECTED],
  );
  return rows;
}

(async () => {
  const client = new Client({ connectionString: readEnv().DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const before = await columns(client);
    console.log(`before: ${before.length}/${EXPECTED.length} columns present`);

    if (!process.argv.includes('--check')) {
      for (const sql of STATEMENTS) {
        await client.query(sql);
        console.log('ok:', sql.replace(/\s+/g, ' ').slice(0, 70));
      }
    }

    const after = await columns(client);
    console.log('after:');
    for (const r of after) {
      console.log(`  ${r.column_name} ${r.data_type} null=${r.is_nullable} default=${r.column_default ?? '-'}`);
    }
    if (after.length !== EXPECTED.length) {
      throw new Error(`Only ${after.length}/${EXPECTED.length} columns exist`);
    }
    console.log('0019 applied.');
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
