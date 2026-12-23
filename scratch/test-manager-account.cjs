#!/usr/bin/env node
/**
 * Temporary manager account for exercising the mobile app end to end.
 *
 *   node scratch/test-manager-account.cjs            # create or reset + verify login
 *   node scratch/test-manager-account.cjs --retire   # deactivate and scrub credentials
 *
 * The account is a plain `manager` scoped to DZW: enough to clear end-of-day,
 * refunds, purchase orders, payment requests and transfers, not enough to
 * approve an expense (manager level is required for those). It never gets a
 * deterministic password — one is printed once per run.
 *
 * Retire instead of delete on purpose: `audit_log.staff_id` has no cascade, so a
 * staff row that has signed in cannot be deleted without destroying its audit
 * trail. Retiring deactivates the row, drops the email and clears both hashes.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { Client } = require('pg');

const EMAIL = 'test.manager@jadexpress.local';
const STORE_CODE = 'DZW';
const API = 'http://localhost:3001/api/v1';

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

function newPassword() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(14);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `Jx-${out}`;
}

async function connect() {
  const env = readEnv();
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL missing from api/.env');
  const client = new Client({
    connectionString: env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  return client;
}

async function retire(client) {
  // Retire by email *or* name: a retired row has its email cleared, so matching
  // on name is what stops a re-run from leaving retired copies behind.
  const { rows } = await client.query(
    `select id from staff_profile
      where email = $1
         or (first_name = 'Test' and last_name = 'Manager' and role = 'manager')`,
    [EMAIL],
  );
  if (!rows.length) {
    console.log(`No ${EMAIL} row — nothing to retire.`);
    return;
  }
  for (const row of rows) {
    const id = row.id;
    await client.query(
      `update staff_profile
          set is_active = false,
              email = null,
              password_hash = null,
              updated_at = now()
        where id = $1`,
      [id],
    );
    await client.query(
      'update refresh_token set revoked_at = now() where staff_id = $1 and revoked_at is null',
      [id],
    );
    console.log(`Retired ${id}: inactive, email cleared, refresh tokens revoked.`);
  }
  console.log('Audit rows are kept — `audit_log.staff_id` has no cascade.');
}

async function create(client) {
  const { rows: stores } = await client.query(
    'select id, name from store where code = $1',
    [STORE_CODE],
  );
  if (!stores.length) throw new Error(`Store ${STORE_CODE} not found`);
  const store = stores[0];

  const password = newPassword();
  const passwordHash = await bcrypt.hash(password, 10);
  // Required column; the mobile app has no PIN sign-in, so this is never used.
  const pinHash = await bcrypt.hash(crypto.randomInt(100000, 999999).toString(), 10);

  const { rows: existing } = await client.query(
    `select id from staff_profile
      where email = $1
         or (first_name = 'Test' and last_name = 'Manager' and role = 'manager')
      order by created_at
      limit 1`,
    [EMAIL],
  );

  let id;
  if (existing.length) {
    id = existing[0].id;
    await client.query(
      `update staff_profile
          set is_active = true,
              email = $4,
              store_id = $2,
              role = 'manager',
              password_hash = $3,
              requires_password_change = false,
              failed_pin_attempts = 0,
              pin_locked_until = null,
              updated_at = now()
        where id = $1`,
      [id, store.id, passwordHash, EMAIL],
    );
    console.log(`Reset existing test manager ${id}`);
  } else {
    const { rows: inserted } = await client.query(
      `insert into staff_profile
         (store_id, first_name, last_name, email, role, pin_hash, password_hash,
          is_active, requires_password_change, permissions_override)
       values ($1, 'Test', 'Manager', $2, 'manager', $3, $4, true, false, '{}'::jsonb)
       returning id`,
      [store.id, EMAIL, pinHash, passwordHash],
    );
    id = inserted[0].id;
    console.log(`Created test manager ${id}`);
  }

  console.log(`Branch : ${store.name} (${STORE_CODE})`);
  console.log(`Email  : ${EMAIL}`);
  console.log(`Password: ${password}`);
  console.log('The password is printed once and stored only as a bcrypt hash.');

  // Prove it logs in through the real endpoint before handing it over.
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email: EMAIL, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Login verification failed (${res.status}): ${JSON.stringify(body)}`);
  }
  const staff = (body.data || body).staff || {};
  console.log(
    `Verified: ${res.status} as ${staff.firstName} ${staff.lastName} / ${staff.role} / store ${staff.storeId}`,
  );
}

(async () => {
  const client = await connect();
  try {
    if (process.argv.includes('--retire')) await retire(client);
    else await create(client);
  } finally {
    await client.end();
  }
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
