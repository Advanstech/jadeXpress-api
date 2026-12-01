/**
 * Verifies the courier / order-tracking admin path end to end:
 *   - PUT /storefront/orders/:id/status merges the courier block into
 *     shippingAddress (the same object the customer tracking page renders)
 *   - the timeline gets a human note, and a blank note is filled from the status
 *   - shipped/delivered stamp dispatchedAt / deliveredAt exactly once
 *   - partial updates never wipe a field the admin didn't send
 *   - GET /storefront/orders/track (public) shows the courier to the customer
 *   - GET /storefront/orders (staff) returns line items for the admin list
 *
 * A probe order is inserted straight into storefront_order (no stock movement)
 * and deleted again at the end — no real customer order is touched.
 *
 *   node scratch/verify-courier-tracking.cjs
 *   API_BASE=http://localhost:3002/api/v1 node scratch/verify-courier-tracking.cjs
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

const API = (process.env.API_BASE ?? 'http://localhost:3001/api/v1').replace(/\/$/, '');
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
  console.log(dim(`API: ${API}`));
  const staff = (
    await pool.query(
      `select id, role, store_id from staff_profile
        where role in ('owner','root','super_admin') limit 1`,
    )
  ).rows[0];
  if (!staff) throw new Error('no owner/root staff row to sign with');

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
  const call = async (method, url, body, headers = H) => {
    const res = await fetch(`${API}${url}`, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await res.json().catch(() => null);
    return { status: res.status, json: payload?.data ?? payload };
  };

  const stamp = Date.now();
  const orderNumber = `JX-PROBE-${stamp}`;
  const email = `probe+courier-${stamp}@jadexpress.test`;
  const address = {
    recipientName: 'Probe Customer',
    phone: '0200000000',
    email,
    country: 'Ghana',
    region: 'Greater Accra',
    city: 'Accra',
    street: '1 Probe Street',
    deliveryBranch: 'Dzorwulu Branch',
  };

  const orderId = (
    await pool.query(
      `insert into storefront_order
         (order_number, email, store_id, status, payment_status,
          subtotal_pesewas, shipping_fee_pesewas, total_pesewas, currency,
          shipping_address, timeline)
       values ($1,$2,$3,'pending','unpaid',5000,0,5000,'GHS',$4::jsonb,$5::jsonb)
       returning id`,
      [
        orderNumber,
        email,
        staff.store_id,
        JSON.stringify(address),
        JSON.stringify([{ status: 'pending', note: 'Order placed', createdAt: new Date().toISOString() }]),
      ],
    )
  ).rows[0].id;
  await pool.query(
    `insert into storefront_order_item (order_id, name, price_pesewas, quantity)
     values ($1, 'Probe Item', 5000, 1)`,
    [orderId],
  );
  console.log(dim(`probe order: ${orderNumber} (${orderId})`));
  console.log();

  try {
    // ── 1. Customer sees the plain order before any courier work ────────────
    let track = await call('GET', `/storefront/orders/track?orderNumber=${orderNumber}&email=${encodeURIComponent(email)}`, undefined, {});
    check('public track finds the order', track.status === 200 && track.json?.orderNumber === orderNumber);
    check('no courier block yet', track.json?.shippingAddress?.courier == null);
    check('timeline starts with one event', (track.json?.timeline ?? []).length === 1);

    // ── 2. Dispatch with courier details (blank note → generated sentence) ──
    let res = await call('PUT', `/storefront/orders/${orderId}/status`, {
      status: 'shipped',
      note: '',
      courier: {
        provider: 'Speedaf Express',
        service: 'Same-day',
        trackingNumber: 'SPD-884201',
        eta: 'Today by 6pm',
      },
    });
    check('dispatch accepted', res.status === 200, `status ${res.status}`);
    const c1 = res.json?.shippingAddress?.courier ?? {};
    check('courier provider saved', c1.provider === 'Speedaf Express', c1.provider);
    check('courier service saved', c1.service === 'Same-day', c1.service);
    check('tracking number saved', c1.trackingNumber === 'SPD-884201', c1.trackingNumber);
    check('eta saved', c1.eta === 'Today by 6pm', c1.eta);
    check('dispatchedAt stamped', typeof c1.dispatchedAt === 'string', c1.dispatchedAt);
    const t1 = res.json?.timeline ?? [];
    check('timeline grew to 2', t1.length === 2, `${t1.length} events`);
    check(
      'blank note became a sentence',
      t1[1]?.note === 'Handed to Speedaf Express for delivery',
      t1[1]?.note,
    );

    // ── 3. The customer tracking page (public route) shows it ───────────────
    track = await call('GET', `/storefront/orders/track?orderNumber=${orderNumber}&email=${encodeURIComponent(email)}`, undefined, {});
    check('customer sees status shipped', track.json?.status === 'shipped');
    check(
      'customer sees courier + waybill',
      track.json?.shippingAddress?.courier?.provider === 'Speedaf Express' &&
        track.json?.shippingAddress?.courier?.trackingNumber === 'SPD-884201',
    );
    check(
      'customer timeline shows the dispatch line',
      (track.json?.timeline ?? []).some((e) => e.status === 'shipped' && /Speedaf/.test(e.note)),
    );

    // ── 4. Partial update keeps what was already stored ─────────────────────
    res = await call('PUT', `/storefront/orders/${orderId}/status`, {
      status: 'shipped',
      note: 'Rider delayed by traffic, still out',
      courier: { eta: 'Today by 8pm' },
    });
    const c2 = res.json?.shippingAddress?.courier ?? {};
    check('provider survived a partial update', c2.provider === 'Speedaf Express', c2.provider);
    check('waybill survived a partial update', c2.trackingNumber === 'SPD-884201', c2.trackingNumber);
    check('eta updated', c2.eta === 'Today by 8pm', c2.eta);
    check('dispatchedAt not rewritten', c2.dispatchedAt === c1.dispatchedAt);
    check('admin note kept verbatim', (res.json?.timeline ?? [])[2]?.note === 'Rider delayed by traffic, still out');

    // ── 5. Courier service completed ────────────────────────────────────────
    res = await call('PUT', `/storefront/orders/${orderId}/status`, {
      status: 'delivered',
      note: 'Handed to the customer at the gate',
    });
    check('delivery accepted', res.status === 200, `status ${res.status}`);
    const c3 = res.json?.shippingAddress?.courier ?? {};
    check('deliveredAt stamped', typeof c3.deliveredAt === 'string', c3.deliveredAt);
    check('courier still attached after delivery', c3.provider === 'Speedaf Express');
    check('order status is delivered', res.json?.status === 'delivered');

    track = await call('GET', `/storefront/orders/track?orderNumber=${orderNumber}&email=${encodeURIComponent(email)}`, undefined, {});
    const tl = track.json?.timeline ?? [];
    check('customer timeline ends on delivered', tl[tl.length - 1]?.status === 'delivered');
    check(
      'customer sees the delivery note',
      tl[tl.length - 1]?.note === 'Handed to the customer at the gate',
    );

    // ── 6. Clearing one field is explicit, not accidental ───────────────────
    res = await call('PUT', `/storefront/orders/${orderId}/status`, {
      status: 'delivered',
      courier: { trackingNumber: '' },
    });
    check(
      'empty string clears only that key',
      res.json?.shippingAddress?.courier?.trackingNumber === undefined &&
        res.json?.shippingAddress?.courier?.provider === 'Speedaf Express',
    );

    // ── 7. Validation + the admin list carries items ────────────────────────
    res = await call('PUT', `/storefront/orders/${orderId}/status`, { status: 'teleported' });
    check('unknown status rejected', res.status === 400, `status ${res.status}`);

    const list = await call('GET', '/storefront/orders');
    const row = (Array.isArray(list.json) ? list.json : []).find((o) => o.id === orderId);
    check('staff list includes the probe order', Boolean(row));
    check(
      'staff list carries line items',
      (row?.items ?? []).length === 1 && row.items[0].name === 'Probe Item',
      `${row?.items?.length ?? 'null'} items`,
    );

    // ── 8. Stock untouched — this probe never went through checkout ─────────
    const moves = (
      await pool.query(
        `select count(*)::int as n from stock_movement where reference_id = $1`,
        [orderId],
      )
    ).rows[0].n;
    check('no stock movement was created by the probe', moves === 0);
  } finally {
    await pool.query(`delete from storefront_order where id = $1`, [orderId]).catch(() => {});
    const left = (
      await pool.query(`select count(*)::int as n from storefront_order where id = $1`, [orderId])
    ).rows[0].n;
    check('probe order deleted', left === 0);
    await pool.end();
  }

  console.log();
  console.log(failures === 0 ? ok(`${failures} failures`) : bad(`${failures} failure(s)`));
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error(bad('ABORT'), err?.message ?? err);
  process.exit(1);
});
