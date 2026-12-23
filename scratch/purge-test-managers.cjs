#!/usr/bin/env node
/**
 * One-off cleanup: remove every retired "Test Manager" staff row.
 *
 *   node scratch/purge-test-managers.cjs            # dry run (default)
 *   node scratch/purge-test-managers.cjs --apply    # delete them
 *
 * `audit_log.staff_id` has no cascade, so before deleting the staff rows:
 *   - LOGIN audit rows for these throwaway accounts are deleted (pure test noise);
 *   - any other audit rows (e.g. PRODUCT_UPDATED) are kept with staff_id set to
 *     NULL so the record of what changed survives without a dangling identity.
 * `refresh_token.staff_id` cascades, so tokens go with the row.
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
  const apply = process.argv.includes('--apply');
  const env = readEnv();
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL missing from api/.env');
  const client = new Client({
    connectionString: env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query('begin');

    const { rows: targets } = await client.query(`
      select id, email, is_active
        from staff_profile
       where first_name = 'Test'
         and last_name = 'Manager'
         and role = 'manager'
       order by created_at
    `);
    if (!targets.length) {
      console.log('No Test Manager rows — nothing to remove.');
      await client.query('rollback');
      return;
    }
    const ids = targets.map((t) => t.id);
    console.log(`Found ${ids.length} Test Manager row(s):`);
    for (const t of targets) {
      console.log(`  ${t.id}  active=${t.is_active}  email=${t.email ?? 'null'}`);
    }
    if (targets.some((t) => t.is_active)) {
      throw new Error('Refusing: an active Test Manager row is present.');
    }

    const login = await client.query(
      `delete from audit_logs
        where staff_id = any($1::uuid[]) and action = 'LOGIN'`,
      [ids],
    );
    const keep = await client.query(
      `update audit_logs set staff_id = null
        where staff_id = any($1::uuid[]) and action <> 'LOGIN'`,
      [ids],
    );
    console.log(`LOGIN audit rows deleted      : ${login.rowCount}`);
    console.log(`Other audit rows kept (null id): ${keep.rowCount}`);

    const removed = await client.query(
      'delete from staff_profile where id = any($1::uuid[])',
      [ids],
    );
    console.log(`Staff rows deleted            : ${removed.rowCount}`);

    if (apply) {
      await client.query('commit');
      console.log('Committed.');
    } else {
      await client.query('rollback');
      console.log('Dry run — rolled back. Re-run with --apply to commit.');
    }
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
