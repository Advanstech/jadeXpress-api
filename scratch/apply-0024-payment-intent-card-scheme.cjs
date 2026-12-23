#!/usr/bin/env node
/**
 * Applies drizzle/migrations/0024_payment_intent_card_scheme.sql to the shared
 * Neon database and backfills `card_scheme` on already-captured card intents
 * from the gateway's reporting API (read-only; charges nothing).
 *
 *   node scratch/apply-0024-payment-intent-card-scheme.cjs [--check]
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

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

async function accessToken(env) {
  const res = await fetch(`${env.NGENIUS_BASE_URL}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) throw new Error(`N-Genius auth failed: ${res.status}`);
  return json.access_token;
}

async function cardSchemeFor(token, env, gatewayOrderRef) {
  const res = await fetch(
    `${env.NGENIUS_BASE_URL}/reporting/outlets/${env.NGENIUS_OUTLET_REFERENCE}/orders/${gatewayOrderRef}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`reporting ${res.status}`);
  const card = json?.paymentCards?.[0];
  const raw = card?.cardScheme ?? card?.paymentMethod ?? null;
  const value = (raw ?? '').trim().replace(/\s+/g, ' ').toUpperCase().slice(0, 30);
  return value || null;
}

(async () => {
  const checkOnly = process.argv.includes('--check');
  const env = readEnv();
  const db = new Client({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();

  const hasColumn = async () => {
    const { rows } = await db.query(
      `select 1 from information_schema.columns
        where table_name = 'payment_intent' and column_name = 'card_scheme'`,
    );
    return rows.length > 0;
  };

  const before = await hasColumn();
  console.log(`card_scheme column present: ${before}`);
  if (!before) {
    if (checkOnly) {
      await db.end();
      console.log('check mode — migration not applied');
      return;
    }
    await db.query(`ALTER TABLE "payment_intent" ADD COLUMN IF NOT EXISTS "card_scheme" varchar(30)`);
    console.log('applied: added payment_intent.card_scheme');
  }

  const { rows } = await db.query(
    `select id, reference, gateway_order_ref, channel, status
       from payment_intent
      where channel = 'card'
        and status = 'captured'
        and gateway_order_ref is not null
        and card_scheme is null
      order by created_at desc`,
  );
  console.log(`captured card intents missing card_scheme: ${rows.length}`);
  if (checkOnly || rows.length === 0) {
    await db.end();
    return;
  }

  const token = await accessToken(env);
  for (const row of rows) {
    try {
      const scheme = await cardSchemeFor(token, env, row.gateway_order_ref);
      if (!scheme) {
        console.log(`- ${row.reference}: gateway reported no card scheme`);
        continue;
      }
      await db.query(`update payment_intent set card_scheme = $1, updated_at = now() where id = $2`, [
        scheme,
        row.id,
      ]);
      console.log(`- ${row.reference}: card_scheme = ${scheme}`);
    } catch (err) {
      console.warn(`- ${row.reference}: could not backfill (${err.message})`);
    }
  }

  const { rows: after } = await db.query(
    `select card_scheme, count(*)::int as n
       from payment_intent
      where status = 'captured' and channel = 'card'
      group by card_scheme
      order by n desc`,
  );
  console.log('captured card intents by scheme:', after);
  await db.end();
})().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
