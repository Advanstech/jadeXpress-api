/* Read-only probe: what payment methods does the Stanbic outlet actually expose?
 * Loads the most recent gateway order from payment_intent and asks the
 * reporting API for it. Creates nothing, charges nothing.
 *
 *   node scratch/inspect-ngenius-order.cjs
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}

(async () => {
  const db = new Client({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();
  const { rows } = await db.query(
    `select id, gateway_order_ref, status, amount_pesewas, channel, created_at
       from payment_intent
      where gateway_order_ref is not null
      order by created_at desc
      limit 5`,
  );
  console.log('recent intents:\n', rows);
  if (!rows.length) {
    await db.end();
    return;
  }
  await db.end();

  const base = env.NGENIUS_BASE_URL;
  const outlet = env.NGENIUS_OUTLET_REFERENCE;

  const tokenRes = await fetch(`${base}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  });
  const token = (await tokenRes.json()).access_token;
  if (!token) throw new Error(`auth failed: ${tokenRes.status}`);

  for (const row of rows) {
    const res = await fetch(`${base}/reporting/outlets/${outlet}/orders/${row.gateway_order_ref}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json().catch(() => null);
    console.log(`\n--- ${row.gateway_order_ref} (${row.status}) ---`);
    console.log('http', res.status);
    console.log(JSON.stringify({ paymentMethods: json?.paymentMethods, status: json?.status, amount: json?.amount, paymentCards: json?.paymentCards }, null, 2));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
