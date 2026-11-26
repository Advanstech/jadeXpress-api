/**
 * Verifies the POSITIVE tender path: a gateway-captured intent is consumed by
 * the sale, the payment is recorded with provenance `gateway`, and voiding the
 * sale puts the stock back through the ledger.
 *
 * The capture is simulated in the database because the sandbox has no test
 * wallet that can approve a MoMo prompt. Everything else is the real API.
 * The probe sale is voided at the end; the resulting records are left in place
 * (voided, clearly labelled) rather than deleted.
 *
 *   node scratch/verify-captured-sale.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('@neondatabase/serverless');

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

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
});

function sign(payload, secret) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

(async () => {
  const staff = (
    await pool.query(
      `select id, role, store_id, first_name || ' ' || last_name as name from staff_profile
        where role in ('owner','root','super_admin') limit 1`,
    )
  ).rows[0];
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
  const H = { Authorization: `Bearer ${token}`, 'X-Store-Id': staff.store_id };
  const call = async (method, url, body) => {
    const res = await fetch(`${API}${url}`, {
      method,
      headers: body ? { ...H, 'Content-Type': 'application/json' } : H,
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await res.json().catch(() => null);
    return { status: res.status, json: payload?.data ?? payload };
  };

  const product = (
    await pool.query(
      `select p.id, p.name, p.sku, si.quantity_on_hand, si.quantity_on_hand as before
         from product p join stock_item si on si.product_id = p.id
        where si.store_id = $1 and si.quantity_on_hand > 2
        limit 1`,
      [staff.store_id],
    )
  ).rows[0];
  if (!product) throw new Error('no stocked product');
  console.log(dim(`product: ${product.name} (${product.quantity_on_hand} on hand)`));

  // ── 1. create the intent, then simulate the bank capturing it ─────────────
  const created = await call('POST', '/payments/intents', {
    channel: 'momo',
    amountPesewas: 100,
    phone: '0244123456',
    network: 'MTN',
    label: 'Captured-sale verification',
  });
  check('intent created', created.status === 201, `status ${created.status}`);
  const intent = created.json;
  if (!intent?.id) {
    console.log(intent);
    process.exit(1);
  }

  await pool.query(
    `update payment_intent
        set status = 'captured', gateway_state = 'PURCHASED', captured_at = now(), updated_at = now()
      where id = $1`,
    [intent.id],
  );
  console.log(dim(`simulated capture for ${intent.reference}`));

  // ── 2. the sale must now be accepted and tagged as gateway money ──────────
  const sale = await call('POST', '/sales', {
    clientId: crypto.randomUUID(),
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
    paymentIntentId: intent.id,
    notes: 'Automated gateway verification probe — voided immediately',
  });
  check('sale accepted on a captured intent', sale.status === 201, `status ${sale.status} ${JSON.stringify(sale.json)?.slice(0, 160)}`);
  // POST /sales answers { sale, ... }
  const receipt = sale.json?.sale ?? sale.json;
  const saleId = receipt?.id;
  check('sale carries the gateway reference', receipt?.momoReference === intent.gatewayOrderRef, `${receipt?.momoReference} vs ${intent.gatewayOrderRef}`);
  check('receipt issued', !!receipt?.receiptNumber, receipt?.receiptNumber);

  if (saleId) {
    const { rows: payRows } = await pool.query(
      `select source, reference, amount_pesewas, method from payment where sale_id = $1`,
      [saleId],
    );
    check('payment recorded', payRows.length === 1, JSON.stringify(payRows));
    check('payment provenance is gateway (not cashier-typed)', payRows[0]?.source === 'gateway', payRows[0]?.source);
    check('payment reference is the bank order ref', payRows[0]?.reference === intent.gatewayOrderRef, payRows[0]?.reference);

    const { rows: intentRows } = await pool.query(
      'select sale_id, status from payment_intent where id = $1',
      [intent.id],
    );
    check('intent is bound to the sale', intentRows[0]?.sale_id === saleId, JSON.stringify(intentRows[0]));

    // ── 3. an intent can only be spent once ────────────────────────────────
    const replay = await call('POST', '/sales', {
      clientId: crypto.randomUUID(),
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
      paymentIntentId: intent.id,
    });
    check('replaying the same intent is refused', replay.status === 400, `status ${replay.status}`);

    // ── 4. void it and confirm stock returns through the ledger ────────────
    const voided = await call('PATCH', '/sales/void', {
      saleId,
      reason: 'Automated gateway verification probe — no customer, voided immediately',
      authorizedById: staff.id,
    });
    check('void accepted', voided.status === 200, `status ${voided.status}`);
    check('sale is voided', voided.json?.status === 'voided', voided.json?.status);

    const { rows: stockRows } = await pool.query(
      'select quantity_on_hand from stock_item where product_id = $1 and store_id = $2',
      [product.id, staff.store_id],
    );
    check(
      'stock restored to the original count',
      stockRows[0].quantity_on_hand === product.before,
      `${product.before} → ${stockRows[0].quantity_on_hand}`,
    );

    const { rows: moves } = await pool.query(
      `select type, quantity_change, quantity_before, quantity_after
         from stock_movement where reference_id = $1 order by created_at`,
      [saleId],
    );
    check(
      'ledger shows the sale and the reversal',
      moves.length === 2 && moves.reduce((s, m) => s + m.quantity_change, 0) === 0,
      JSON.stringify(moves),
    );
  }

  // ── 5. the captured intent is no longer cancellable ──────────────────────
  const cannotCancel = await call('POST', `/payments/intents/${intent.id}/cancel`);
  check(
    'a captured intent cannot be cancelled (refund instead)',
    cannotCancel.status === 400,
    `status ${cannotCancel.status} ${JSON.stringify(cannotCancel.json)?.slice(0, 120)}`,
  );

  console.log(
    dim(`probe records: intent ${intent.id} (${intent.reference}), sale ${saleId ?? 'n/a'}`),
  );
  await pool.end();
  console.log(failures === 0 ? ok('\nALL CHECKS PASSED') : bad(`\n${failures} CHECK(S) FAILED`));
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error(bad(`script error: ${err.message}`));
  await pool.end().catch(() => {});
  process.exit(1);
});
