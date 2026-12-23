#!/usr/bin/env node
/**
 * Read-only: list every staff row named "Test Manager" and count what still
 * references it, so cleanup can pick delete vs retire per row.
 *
 *   node scratch/inspect-test-managers.cjs
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

function readEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  const env = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    env[trimmed.slice(0, eq).trim()] = trimmed
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
  }
  return env;
}

(async () => {
  const env = readEnv();
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL missing from api/.env');
  const client = new Client({
    connectionString: env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    const { rows: targets } = await client.query(`
      select id, first_name || ' ' || last_name as name, role, email, is_active,
             created_at, updated_at
        from staff_profile
       where first_name = 'Test' and last_name = 'Manager'
       order by created_at
    `);
    console.log('Test Manager rows:');
    console.table(targets);
    if (!targets.length) return;

    const ids = targets.map((t) => t.id);

    // Every FK column in the database that points at staff_profile.
    const { rows: fks } = await client.query(`
      select tc.table_name, kcu.column_name, rc.delete_rule
        from information_schema.table_constraints tc
        join information_schema.key_column_usage kcu
          on kcu.constraint_name = tc.constraint_name
         and kcu.table_schema = tc.table_schema
        join information_schema.constraint_column_usage ccu
          on ccu.constraint_name = tc.constraint_name
         and ccu.table_schema = tc.table_schema
        join information_schema.referential_constraints rc
          on rc.constraint_name = tc.constraint_name
       where tc.constraint_type = 'FOREIGN KEY'
         and ccu.table_name = 'staff_profile'
       order by tc.table_name, kcu.column_name
    `);

    const totals = new Map();
    for (const fk of fks) {
      const { rows } = await client.query(
        `select staff_id, count(*)::int as n
           from (
             select unnest($1::uuid[]) as staff_id
           ) s
           cross join lateral (
             select 1
               from "${fk.table_name}" t
              where t."${fk.column_name}" = s.staff_id
           ) hit
          group by staff_id`,
        [ids],
      );
      for (const r of rows) {
        const key = `${fk.table_name}.${fk.column_name} (${fk.delete_rule})`;
        if (!totals.has(key)) totals.set(key, {});
        totals.get(key)[r.staff_id] = Number(r.n);
      }
    }
    for (const [key, byId] of totals) {
      console.log(`\n${key}`);
      console.table(byId);
    }
  } finally {
    await client.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
