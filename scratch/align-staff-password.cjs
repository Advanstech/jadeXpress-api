#!/usr/bin/env node
/**
 * One-off (2026-12-03): the POS staff row and the storefront customer row for
 * hanson.pepra@gmail.com each carry their own bcrypt password. The owner knows
 * the storefront one, so copy that verifier onto the staff row — one password
 * now signs in to web (POS), enter_ (storefront) and the mobile app, which all
 * call this same API.
 *
 *   node scratch/align-staff-password.cjs          # copy + verify
 *   node scratch/align-staff-password.cjs --check  # read-only
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const EMAIL = 'hanson.pepra@gmail.com';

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
  const { rows } = await client.query(
    `select s.id as staff_id,
            s.password_hash as staff_hash,
            s.updated_at as staff_updated_at,
            c.password_hash as customer_hash,
            (s.password_hash = c.password_hash) as same_hash
       from staff_profile s
       join customer c on lower(c.email) = lower(s.email)
      where lower(s.email) = lower($1)`,
    [EMAIL],
  );
  if (!rows.length) throw new Error(`No staff+customer pair for ${EMAIL}`);
  const r = rows[0];
  return {
    staffId: r.staff_id,
    same: r.same_hash,
    staffUpdatedAt: r.staff_updated_at,
    staffHashLen: r.staff_hash ? r.staff_hash.length : 0,
    customerHashLen: r.customer_hash ? r.customer_hash.length : 0,
    staffHash: r.staff_hash,
    customerHash: r.customer_hash,
  };
}

(async () => {
  const checkOnly = process.argv.includes('--check');
  const env = readEnv();
  const client = new Client({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const before = await snapshot(client);
    console.log('before:', {
      sameHash: before.same,
      staffUpdatedAt: before.staffUpdatedAt,
      staffHashLen: before.staffHashLen,
      customerHashLen: before.customerHashLen,
    });
    if (checkOnly || before.same) {
      console.log(checkOnly ? 'check only — nothing written' : 'already aligned — nothing to do');
      return;
    }

    const { rowCount } = await client.query(
      `update staff_profile s
          set password_hash = c.password_hash,
              updated_at = now()
         from customer c
        where lower(c.email) = lower(s.email)
          and lower(s.email) = lower($1)`,
      [EMAIL],
    );
    console.log('rows updated:', rowCount);

    const after = await snapshot(client);
    console.log('after:', {
      sameHash: after.same,
      staffUpdatedAt: after.staffUpdatedAt,
      staffHashLen: after.staffHashLen,
    });
    if (!after.same) throw new Error('Hashes still differ after update');
    if (after.staffHash !== before.customerHash) throw new Error('Staff hash does not match the customer verifier');
    console.log(`OK — ${EMAIL} now verifies with the storefront password on web, enter_ and mobile.`);
  } finally {
    await client.end();
  }
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
