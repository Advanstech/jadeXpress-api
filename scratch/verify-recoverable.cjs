/**
 * Verify the lost-connection recovery path for POS tenders:
 *   - GET /payments/intents/recoverable answers for a staff token (route order
 *     matters: `intents/:id` parses a UUID and would 400 on `recoverable`);
 *   - it only ever returns captured intents with no sale attached;
 *   - the amount filter is exact and the channel filter is honoured.
 *
 * Read-only: GETs only. The API must be running on :3001.
 *
 *   node scratch/verify-recoverable.cjs
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const API_ROOT = path.resolve(__dirname, '..');
const env = {};
for (const line of fs.readFileSync(path.join(API_ROOT, '.env'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"|"$/g, '');
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(payload, secret) {
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ ...payload, iat: now, exp: now + 900 });
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const BASE = process.env.API_BASE ?? 'http://localhost:3001/api/v1';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function get(p, token, storeId) {
  const res = await fetch(`${BASE}/${p}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(storeId ? { 'X-Store-Id': storeId } : {}),
    },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text.slice(0, 300);
  }
  // The API wraps every response in { success, data, timestamp }.
  return { status: res.status, body: body?.data ?? body };
}

(async () => {
  const db = new Client({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();

  // Any branch with a manager-level login and at least one captured intent.
  const { rows: staffRows } = await db.query(
    `select id, store_id, first_name, role::text as role from staff_profile
      where role::text in ('manager','owner','super_admin','root','head_pharmacist')
      order by (store_id = '6b876c00-664c-4472-bf3d-db7ec7f51d6c') desc
      limit 1`,
  );
  if (!staffRows.length) throw new Error('No manager-level staff found');
  const staff = staffRows[0];
  const token = sign({ sub: staff.id, role: staff.role, storeId: staff.store_id }, env.JWT_SECRET);

  const { rows: capturedRows } = await db.query(
    `select id, reference, channel, amount_pesewas, sale_id
       from payment_intent
      where store_id = $1 and status = 'captured'
      order by captured_at desc nulls last limit 5`,
    [staff.store_id],
  );

  console.log(
    `store ${staff.store_id} · ${staff.first_name} (${staff.role}) · ${capturedRows.length} captured intent(s)\n`,
  );

  // 1. Route is reachable (not swallowed by intents/:id) and returns a list.
  const all = await get('payments/intents/recoverable', token, staff.store_id);
  check(
    'route answers with an intent list',
    all.status === 200 && Array.isArray(all.body?.intents),
    `HTTP ${all.status} · ${Array.isArray(all.body?.intents) ? `${all.body.intents.length} row(s)` : JSON.stringify(all.body).slice(0, 120)}`,
  );

  // 2. Only captured, unattached rows from this branch — compare against the
  //    same window the API applies (24h) instead of trusting the payload.
  const { rows: expectedRows } = await db.query(
    `select id from payment_intent
      where store_id = $1 and status = 'captured' and sale_id is null
        and captured_at > now() - interval '24 hours'`,
    [staff.store_id],
  );
  const expected = new Set(expectedRows.map((r) => r.id));
  const rows = all.body?.intents ?? [];
  check(
    'only unattached captures from this branch are offered',
    rows.every((r) => r.status === 'captured' && expected.has(r.id)),
    `${rows.length} offered / ${expected.size} expected`,
  );
  check(
    'every offered row carries its capture time',
    rows.every((r) => !!r.capturedAt),
    rows.map((r) => r.capturedAt ?? 'null').join(',') || 'empty',
  );

  // 3. Amount filter is exact (one pesewa off must not match).
  const sample = capturedRows.find((r) => !r.sale_id);
  if (!sample) {
    console.log('SKIP: no captured-but-unsold intent to filter on');
  } else {
    const exact = await get(
      `payments/intents/recoverable?channel=${sample.channel}&amountPesewas=${sample.amount_pesewas}`,
      token,
      staff.store_id,
    );
    const offByOne = await get(
      `payments/intents/recoverable?channel=${sample.channel}&amountPesewas=${sample.amount_pesewas + 1}`,
      token,
      staff.store_id,
    );
    const exactIds = (exact.body?.intents ?? []).map((r) => r.id);
    const offIds = (offByOne.body?.intents ?? []).map((r) => r.id);
    check('exact amount finds the captured row', exactIds.includes(sample.id), `${sample.reference}`);
    check('one pesewa off does not', !offIds.includes(sample.id), `amount ${sample.amount_pesewas + 1}`);
  }

  // 4. Another store's token never sees this store's money.
  const { rows: otherStore } = await db.query(
    `select id, store_id, role::text as role from staff_profile where store_id <> $1 limit 1`,
    [staff.store_id],
  );
  if (otherStore.length) {
    const otherToken = sign(
      { sub: otherStore[0].id, role: otherStore[0].role, storeId: otherStore[0].store_id },
      env.JWT_SECRET,
    );
    const cross = await get('payments/intents/recoverable', otherToken, otherStore[0].store_id);
    const leaked = (cross.body?.intents ?? []).some((r) => expected.has(r.id));
    check('other branch sees none of this branch\'s intents', !leaked, `HTTP ${cross.status}`);
  } else {
    console.log('SKIP: only one branch has staff');
  }

  await db.end();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
