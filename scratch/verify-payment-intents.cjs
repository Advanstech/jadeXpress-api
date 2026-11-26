/**
 * Live verification of the payment-intent seam against the running local API
 * and the Stanbic/N-Genius sandbox. Read-only w.r.t. inventory: the only write
 * attempt is a sale that MUST be rejected (cancelled intent) and rolled back.
 *
 *   node scratch/verify-payment-intents.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('@neondatabase/serverless');

// ── env ──────────────────────────────────────────────────────────────────────
const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}

const API = 'http://localhost:3001/api/v1';
const ok = (c) => `\x1b[32m${c}\x1b[0m`;
const bad = (c) => `\x1b[31m${c}\x1b[0m`;
const dim = (c) => `\x1b[2m${c}\x1b[0m`;
let failures = 0;
const check = (label, cond, detail = '') => {
  if (cond) console.log(`${ok('PASS')} ${label}${detail ? dim(` — ${detail}`) : ''}`);
  else {
    failures++;
    console.log(`${bad('FAIL')} ${label}${detail ? dim(` — ${detail}`) : ''}`);
  }
};

function sign(payload, secret) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
});

(async () => {
  const staff = (
    await pool.query(
      `select id, role, store_id, first_name || ' ' || last_name as name from staff_profile
       where role in ('owner','root','super_admin') limit 1`,
    )
  ).rows[0];
  if (!staff) throw new Error('no owner staff row');
  console.log(dim(`acting as ${staff.name} (${staff.role}) store ${staff.store_id}`));

  const token = sign(
    {
      sub: staff.id,
      role: staff.role,
      storeId: staff.store_id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    env.JWT_SECRET,
  );
  const H = {
    Authorization: `Bearer ${token}`,
    'X-Store-Id': staff.store_id,
  };
  const call = async (method, url, body) => {
    const res = await fetch(`${API}${url}`, {
      method,
      // Fastify rejects an empty body when the JSON content-type is set, so the
      // header only travels with an actual payload (same as the POS client).
      headers: body ? { ...H, 'Content-Type': 'application/json' } : H,
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await res.json().catch(() => null);
    // The API wraps every response as { success, data, timestamp }.
    return { status: res.status, json: payload?.data ?? payload };
  };

  // ── 1. create a MoMo intent ────────────────────────────────────────────────
  const created = await call('POST', '/payments/intents', {
    channel: 'momo',
    amountPesewas: 100,
    phone: '0244123456',
    network: 'MTN',
    label: 'JadeXpress verification',
  });
  const intent = created.json;
  check('POST /payments/intents → 201', created.status === 201, `status ${created.status}`);
  if (created.status !== 201) {
    console.log(created.json);
    process.exit(1);
  }
  check('intent has reference', /^PI-/.test(intent.reference ?? ''), intent.reference);
  check(
    'payment URL is the Stanbic sandbox',
    typeof intent.paymentUrl === 'string' && intent.paymentUrl.includes('stanbicbank.com.gh'),
    intent.paymentUrl?.slice(0, 70),
  );
  check(
    'gateway order ref captured',
    !!intent.gatewayOrderRef,
    intent.gatewayOrderRef,
  );
  check(
    'status is awaiting the payer',
    ['pending_customer', 'created'].includes(intent.status),
    intent.status,
  );
  check('delivery is redirect (hosted page)', intent.delivery === 'redirect', intent.delivery);

  // ── 2. poll it (cashier path, what the POS modal does every 3s) ────────────
  const polled = await call('GET', `/payments/intents/${intent.id}?refresh=true`);
  check('GET intent with refresh → 200', polled.status === 200, `status ${polled.status}`);
  check(
    'gateway state reflects the bank (not fabricated)',
    !!polled.json?.gatewayState,
    `state=${polled.json?.gatewayState} status=${polled.json?.status}`,
  );

  // ── 3. a sale must NOT be accepted on an uncaptured intent ─────────────────
  const product = (
    await pool.query(
      `select p.id, p.name, p.sku, si.quantity_on_hand
         from product p join stock_item si on si.product_id = p.id
        where si.store_id = $1 and si.quantity_on_hand > 2
        limit 1`,
      [staff.store_id],
    )
  ).rows[0];
  if (!product) throw new Error('no stocked product in the active store');
  const clientId = crypto.randomUUID();
  const blocked = await call('POST', '/sales', {
    clientId,
    storeId: staff.store_id,
    items: [
      {
        productId: product.id,
        quantity: 1,
        unitPricePesewas: 100,
        discountAmountPesewas: 0,
        productNameSnapshot: product.name,
        productSkuSnapshot: product.sku,
      },
    ],
    tenderType: 'momo',
    tenderBreakdown: [{ type: 'momo', amountPesewas: 100 }],
    tenderedPesewas: 100,
    momoReference: 'TEST-UNCLEARED',
    paymentIntentId: intent.id,
  });
  check(
    'POST /sales with an uncaptured intent is rejected',
    blocked.status === 400,
    `status ${blocked.status} ${blocked.json?.message ?? ''}`,
  );
  const leftover = await pool.query('select 1 from sale where client_id = $1', [clientId]);
  check('rejected sale left nothing behind (rolled back)', leftover.rowCount === 0);
  const stockAfter = await pool.query(
    'select quantity_on_hand from stock_item where product_id = $1 and store_id = $2',
    [product.id, staff.store_id],
  );
  check(
    'stock untouched by the rejected sale',
    stockAfter.rows[0].quantity_on_hand === product.quantity_on_hand,
    `${product.quantity_on_hand} → ${stockAfter.rows[0].quantity_on_hand}`,
  );

  // ── 4. cancel, then re-poll: no resurrection, no second charge ─────────────
  const cancelled = await call('POST', `/payments/intents/${intent.id}/cancel`);
  check(
    'POST /payments/intents/:id/cancel → 200',
    cancelled.status === 200 || cancelled.status === 201,
    `status ${cancelled.status} ${JSON.stringify(cancelled.json)?.slice(0, 200)}`,
  );
  check('intent is cancelled', cancelled.json?.status === 'cancelled', cancelled.json?.status);
  const afterCancel = await call('GET', `/payments/intents/${intent.id}?refresh=true`);
  check(
    'cancelled intent never flips back to capturable',
    ['cancelled', 'failed', 'expired'].includes(afterCancel.json?.status),
    afterCancel.json?.status,
  );

  // ── 5. webhook signature handling ─────────────────────────────────────────
  const unsigned = await fetch(`${API}/payments/ngenius/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventName: 'spoofed.approved', orderReference: intent.gatewayOrderRef }),
  });
  const unsignedBody = await unsigned.json().catch(() => null);
  const unsignedData = unsignedBody?.data ?? unsignedBody;
  check(
    'an unsigned webhook can never capture on its own word',
    unsigned.status === 200 && unsignedData?.intentStatus !== 'captured',
    `status ${unsigned.status} ${JSON.stringify(unsignedData)}`,
  );
  const intentAfterWebhook = await call('GET', `/payments/intents/${intent.id}?refresh=false`);
  check(
    'spoofed webhook did not capture the intent',
    intentAfterWebhook.json?.status !== 'captured',
    intentAfterWebhook.json?.status,
  );

  // ── 6. storefront payment-status route is public and honest ───────────────
  // NOTE: POST /storefront/orders deducts stock on creation, so this probe
  // deliberately does NOT create one — it only checks the public route exists
  // and refuses to invent a status for an unknown order.
  const missing = await fetch(`${API}/storefront/orders/${crypto.randomUUID()}/payment-status`);
  const missingBody = await missing.json().catch(() => null);
  check(
    'public payment-status answers without auth (404 for unknown order)',
    missing.status === 404,
    `status ${missing.status} ${JSON.stringify(missingBody)?.slice(0, 90)}`,
  );
  check(
    'unknown order is never reported as paid',
    !JSON.stringify(missingBody ?? {}).includes('"paid"'),
  );

  await pool.end();
  console.log(
    failures === 0 ? ok('\nALL CHECKS PASSED') : bad(`\n${failures} CHECK(S) FAILED`),
  );
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error(bad(`script error: ${err.message}`));
  await pool.end().catch(() => {});
  process.exit(1);
});
