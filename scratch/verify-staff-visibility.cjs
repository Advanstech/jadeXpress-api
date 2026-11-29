/**
 * Verify the ledger visibility rule end to end:
 *   - a manager sees receipts from every staff member (and may narrow to one);
 *   - a cashier only ever sees / opens their own receipts, whatever the query.
 *
 * Read-only: it only GETs. The API must be running on :3001.
 *
 *   node scratch/verify-staff-visibility.cjs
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

const BASE = 'http://localhost:3001/api/v1';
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
    body = text.slice(0, 200);
  }
  return { status: res.status, body };
}

(async () => {
  const db = new Client({
    connectionString: env.DATABASE_URL,
    // Neon presents its own CA on a pooled host; this read-only probe mirrors
    // the api/.env sslmode used by the app itself.
    ssl: { rejectUnauthorized: false },
  });
  await db.connect();

  const { rows: storeRows } = await db.query(
    `select s.store_id, count(*)::int as sales
       from sale s group by 1 order by 2 desc limit 1`,
  );
  const storeId = storeRows[0].store_id;

  const { rows: cashierRows } = await db.query(
    `select s.cashier_id, count(*)::int as sales, p.first_name, p.role::text as role
       from sale s join staff_profile p on p.id = s.cashier_id
      where s.store_id = $1
      group by s.cashier_id, p.first_name, p.role::text
      order by 2 asc`,
    [storeId],
  );
  const { rows: managerRows } = await db.query(
    `select id, first_name, role::text as role from staff_profile
      where store_id = $1
        and role::text in ('manager','owner','super_admin','root','head_pharmacist')
      order by case role::text when 'root' then 0 when 'super_admin' then 1 when 'owner' then 2 else 3 end
      limit 1`,
    [storeId],
  );
  if (!managerRows.length) throw new Error('No manager-level staff in the busiest store');

  // The rule only bites below supervisor level, so the "cashier" side of the
  // test has to be a staff member who genuinely sits under that cut-off.
  const ELEVATED = new Set(['supervisor', 'manager', 'head_pharmacist', 'owner', 'root', 'super_admin']);
  const floorStaff = cashierRows.filter((r) => !ELEVATED.has(r.role));
  if (cashierRows.length < 2 || floorStaff.length === 0) {
    console.log('SKIP: no floor-level seller alongside a manager in the busiest store');
    await db.end();
    return;
  }

  const manager = managerRows[0];
  const cashier = {
    id: floorStaff[0].cashier_id,
    first_name: floorStaff[0].first_name,
    role: floorStaff[0].role,
  };
  const otherCashierId = cashierRows.find((r) => r.cashier_id !== cashier.id).cashier_id;

  const secret = env.JWT_SECRET;
  const managerToken = sign({ sub: manager.id, role: manager.role, storeId }, secret);
  const cashierToken = sign({ sub: cashier.id, role: cashier.role, storeId }, secret);

  console.log(
    `store ${storeId} · manager ${manager.first_name} (${manager.role}) · cashier ${cashier.first_name} (${cashier.role})\n`,
  );

  // 1. Manager sees the whole branch, including their own rows.
  const managerList = await get('sales?page=1&limit=50', managerToken, storeId);
  const managerRows2 = managerList.body?.data?.data ?? [];
  const distinctCashiers = new Set(managerRows2.map((r) => r.cashierId));
  check(
    'manager list covers several staff',
    managerList.status === 200 && distinctCashiers.size > 1,
    `${managerRows2.length} rows / ${distinctCashiers.size} cashiers`,
  );
  check(
    'manager list summarises line items',
    (managerRows2[0]?.items ?? []).length > 0,
    `${managerRows2[0]?.items?.length ?? 0} line(s)`,
  );

  const anotherSaleId = managerRows2.find((r) => r.cashierId !== cashier.id)?.id;

  // 2. Cashier is pinned to their own receipts, even when asking for another's.
  const cashierList = await get('sales?page=1&limit=50', cashierToken, storeId);
  const cashierRows2 = cashierList.body?.data?.data ?? [];
  check(
    'cashier list only contains their own receipts',
    cashierRows2.length > 0 && cashierRows2.every((r) => r.cashierId === cashier.id),
    `${cashierRows2.length} rows`,
  );

  const spoofed = await get(
    `sales?page=1&limit=50&cashierId=${otherCashierId}`,
    cashierToken,
    storeId,
  );
  const spoofedRows = spoofed.body?.data?.data ?? [];
  check(
    'cashier cannot spoof cashierId to read a colleague',
    spoofed.status === 200 && spoofedRows.every((r) => r.cashierId === cashier.id),
    `asked for ${otherCashierId}, got ${spoofedRows.length} own row(s)`,
  );

  // 3. Receipt detail follows the same rule.
  if (anotherSaleId) {
    const cashierDetail = await get(`sales/${anotherSaleId}`, cashierToken, storeId);
    check(
      'cashier cannot open a colleague’s receipt',
      cashierDetail.status === 404,
      `status ${cashierDetail.status}`,
    );
    const managerDetail = await get(`sales/${anotherSaleId}`, managerToken, storeId);
    check(
      'manager can open a colleague’s receipt',
      managerDetail.status === 200,
      `status ${managerDetail.status}`,
    );
    const detailItems = managerDetail.body?.data?.items ?? [];
    check(
      'receipt line items carry the product photo fields',
      detailItems.length > 0 && detailItems.every((i) => 'imageUrl' in i && 'images' in i),
      `${detailItems.length} line(s)`,
    );
  }

  const ownSale = managerRows2.find((r) => r.cashierId === cashier.id);
  if (ownSale) {
    const ownDetail = await get(`sales/${ownSale.id}`, cashierToken, storeId);
    check(
      'cashier can still open their own receipt',
      ownDetail.status === 200,
      `status ${ownDetail.status}`,
    );
  }

  // 4. The refund queue obeys the same line.
  const { rows: refundRows } = await db.query(
    `select id, initiated_by_id from refund_request where store_id = $1 order by created_at desc limit 1`,
    [storeId],
  );
  if (refundRows.length && refundRows[0].initiated_by_id !== cashier.id) {
    const refundId = refundRows[0].id;
    const cashierRefunds = await get('refunds?page=1&limit=50', cashierToken, storeId);
    const refundList = cashierRefunds.body?.data?.data ?? [];
    check(
      'cashier refund queue only shows their own requests',
      cashierRefunds.status === 200 && refundList.every((r) => r.initiatedById === cashier.id),
      `${refundList.length} row(s)`,
    );
    const cashierRefund = await get(`refunds/${refundId}`, cashierToken, storeId);
    check(
      'cashier cannot open a colleague’s refund',
      cashierRefund.status === 404,
      `status ${cashierRefund.status}`,
    );
    const managerRefunds = await get('refunds?page=1&limit=50', managerToken, storeId);
    check(
      'manager sees the whole refund queue',
      managerRefunds.status === 200 && (managerRefunds.body?.data?.data ?? []).length >= 1,
      `${(managerRefunds.body?.data?.data ?? []).length} row(s)`,
    );
  } else {
    console.log('SKIP: no refund raised by another staff member in this branch');
  }

  // 5. Shift detail follows the same rule.
  const { rows: shiftRows } = await db.query(
    `select id, staff_id from eod_shift
      where store_id = $1 and staff_id <> $2
      order by business_date desc limit 1`,
    [storeId, cashier.id],
  );
  if (shiftRows.length) {
    const shiftId = shiftRows[0].id;
    const cashierShift = await get(`eod/shifts/${shiftId}`, cashierToken, storeId);
    check(
      'cashier cannot open a colleague’s shift',
      cashierShift.status === 404,
      `status ${cashierShift.status}`,
    );
    const managerShift = await get(`eod/shifts/${shiftId}`, managerToken, storeId);
    check(
      'manager can open a colleague’s shift',
      managerShift.status === 200,
      `status ${managerShift.status}`,
    );
  } else {
    console.log('SKIP: no shift owned by another staff member in this branch');
  }

  // 6. No store-scoped list can be widened past the caller's branch.
  const cashierPo = await get(
    'suppliers/purchase-orders/store?page=1&limit=50&storeId=all',
    cashierToken,
    storeId,
  );
  const poRows = cashierPo.body?.data?.data ?? [];
  check(
    'purchase orders cannot be widened to other branches',
    cashierPo.status === 200 && poRows.every((r) => r.storeId === storeId),
    `${poRows.length} row(s)`,
  );

  const cashierExpenses = await get('expenses?page=1&limit=50&storeId=all', cashierToken, storeId);
  const expenseRows = cashierExpenses.body?.data?.data ?? [];
  check(
    'expenses cannot be widened to other branches',
    cashierExpenses.status === 200 && expenseRows.every((r) => r.storeId === storeId),
    `${expenseRows.length} row(s)`,
  );

  await db.end();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error(err);
  process.exit(1);
});