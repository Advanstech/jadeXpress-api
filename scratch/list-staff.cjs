#!/usr/bin/env node
/**
 * Read-only helper: which accounts can sign in to the manager app.
 *
 *   node scratch/list-staff.cjs
 *
 * Prints email, name, role, active flag and branch code for every staff row.
 * Never prints a password hash or PIN hash.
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
  if (!env.DATABASE_URL) {
    console.error('DATABASE_URL missing from api/.env');
    process.exit(1);
  }

  const client = new Client({
    connectionString: env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    const { rows } = await client.query(`
      select s.email,
             s.first_name || ' ' || s.last_name as name,
             s.role,
             s.is_active,
             st.code as branch
        from staff_profile s
        left join store st on st.id = s.store_id
       order by s.role, s.first_name
    `);
    console.table(rows);
  } finally {
    await client.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
