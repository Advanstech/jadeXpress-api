/**
 * Verify the supplier surface the manager app now renders — every field the
 * mobile sheets read has to actually come back from the API.
 *
 * Read-only: it only GETs. The API must be running on :3001.
 *
 *   node scratch/verify-supplier-surface.cjs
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

const BASE = process.env.API_BASE || 'http://localhost:3001/api/v1';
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

const has = (row, keys) => keys.every((key) => key in row);

(async () => {
  const db = new Client({
    connectionString: env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await db.connect();

  const { rows: managerRows } = await db.query(
    `select id, first_name, role::text as role, store_id
       from staff_profile
      where role::text in ('manager','owner','super_admin','root')
      order by case role::text when 'root' then 0 when 'super_admin' then 1 when 'owner' then 2 else 3 end
      limit 1`,
  );
  if (!managerRows.length) throw new Error('No manager-level staff');
  const manager = managerRows[0];
  const token = sign({ sub: manager.id, role: manager.role, storeId: manager.store_id }, env.JWT_SECRET);
  console.log(`signed ${manager.role} ${manager.first_name} · store ${manager.store_id}\n`);

  // ── 1. Directory ──────────────────────────────────────────────────────────
  const list = await get('suppliers?page=1&limit=5', token, manager.store_id);
  const rows = list.body?.data?.data ?? [];
  check('supplier directory lists rows', list.status === 200 && rows.length > 0, `${rows.length} row(s)`);
  check(
    'supplier rows carry every field the record sheet shows',
    rows.every((r) =>
      has(r, [
        'id',
        'code',
        'name',
        'contactPerson',
        'phone',
        'email',
        'address',
        'city',
        'country',
        'taxId',
        'paymentTermsDays',
        'creditLimitPesewas',
        'catalogueUrl',
        'isActive',
        'notes',
      ]),
    ),
    Object.keys(rows[0] ?? {}).join(','),
  );

  const withInactive = await get('suppliers?page=1&limit=200&includeInactive=true', token, manager.store_id);
  const allRows = withInactive.body?.data?.data ?? [];
  check(
    'includeInactive=true is accepted and widens the list',
    withInactive.status === 200 && allRows.length >= rows.length,
    `${allRows.length} vs ${rows.length} active`,
  );
  const inactive = allRows.filter((r) => r.isActive === false);
  if (inactive.length) {
    check('a deactivated supplier is still listed on request', true, `${inactive.length} inactive`);
  }

  // ── 2. Pick the richest supplier in the book ──────────────────────────────
  const { rows: poCounts } = await db.query(
    `select supplier_id, count(*)::int as pos
       from purchase group by 1 order by 2 desc limit 5`,
  );
  const candidates = [...new Set([...poCounts.map((r) => r.supplier_id), ...allRows.map((r) => r.id)])];
  let chosen = null;
  for (const id of candidates.slice(0, 40)) {
    const owned = await get(`suppliers/${id}/products`, token, manager.store_id);
    const pos = await get(`suppliers/${id}/purchase-orders?page=1&limit=5`, token, manager.store_id);
    const count = owned.body?.data?.data?.length ?? 0;
    const poTotal = pos.body?.data?.meta?.total ?? 0;
    if (count > 0 || poTotal > 0) {
      chosen = { id, owned, pos, count, poTotal };
      break;
    }
  }
  if (!chosen) throw new Error('No supplier with products or purchase orders');

  const detail = await get(`suppliers/${chosen.id}`, token, manager.store_id);
  check(
    'supplier detail carries the commercial fields',
    detail.status === 200 &&
      has(detail.body?.data ?? {}, ['paymentTermsDays', 'creditLimitPesewas', 'catalogueUrl', 'isActive']),
    `terms ${detail.body?.data?.paymentTermsDays} · credit ${detail.body?.data?.creditLimitPesewas}`,
  );

  // ── 3. Products supplied ──────────────────────────────────────────────────
  const productRows = chosen.owned.body?.data?.data ?? [];
  check(
    'products supplied come back with stock and price',
    chosen.owned.status === 200 &&
      productRows.every((p) =>
        has(p, ['id', 'name', 'sku', 'quantity', 'stockLevel', 'sellingPricePesewas', 'category']),
      ),
    `${productRows.length} product(s), total ${chosen.owned.body?.data?.total}`,
  );

  // ── 4. Purchase orders ────────────────────────────────────────────────────
  const poRows = chosen.pos.body?.data?.data ?? [];
  check(
    'supplier POs carry number, status, money and branch',
    chosen.pos.status === 200 &&
      poRows.every((po) =>
        has(po, ['id', 'poNumber', 'status', 'totalPesewas', 'balancePesewas', 'orderDate', 'storeName']),
      ),
    `${poRows.length} row(s) of ${chosen.poTotal}`,
  );

  const storeList = await get('suppliers/purchase-orders/store?page=1&limit=5', token, manager.store_id);
  check(
    'branch PO queue answers for a staff token',
    storeList.status === 200 && Array.isArray(storeList.body?.data?.data),
    `${storeList.body?.data?.meta?.total ?? 0} total`,
  );

  if (poRows.length) {
    const po = poRows[0];
    const poDetail = await get(
      `suppliers/purchase-orders/${po.id}?storeId=${po.storeId}`,
      token,
      manager.store_id,
    );
    const items = poDetail.body?.data?.items ?? [];
    check(
      'PO detail returns its line items with product names',
      poDetail.status === 200 && items.length > 0,
      `${items.length} line(s)`,
    );
    check(
      'PO line items carry the fields the sheet prints',
      items.every((i) =>
        has(i, ['id', 'name', 'sku', 'quantityOrdered', 'quantityReceived', 'unitCostPesewas', 'totalCostPesewas']),
      ),
      items[0] ? `${items[0].name} · ${items[0].quantityReceived}/${items[0].quantityOrdered}` : 'none',
    );

    // A PO belongs to one branch: pinned to another active branch it has to
    // miss (404). Cross-branch roles see every branch unless they pin one —
    // the mobile sheet always pins the PO's own storeId.
    const { rows: otherStore } = await db.query(
      `select id from store where id <> $1 and status = 'active' limit 1`,
      [po.storeId],
    );
    if (otherStore.length) {
      const foreign = await get(
        `suppliers/purchase-orders/${po.id}?storeId=${otherStore[0].id}`,
        token,
        otherStore[0].id,
      );
      check('a PO pinned to another branch is not found', foreign.status === 404, `status ${foreign.status}`);
    } else {
      console.log('SKIP  cross-branch PO check — no second active store');
    }
  }

  // ── 5. Invoices ───────────────────────────────────────────────────────────
  const invoices = await get(`suppliers/${chosen.id}/invoices?page=1&limit=50`, token, manager.store_id);
  const invoiceRows = invoices.body?.data?.data ?? [];
  check(
    'supplier invoices carry number, dates and balances',
    invoices.status === 200 &&
      invoiceRows.every((inv) =>
        has(inv, [
          'id',
          'invoiceNumber',
          'issuedDate',
          'totalAmountPesewas',
          'paidAmountPesewas',
          'balancePesewas',
          'purchaseOrderId',
        ]),
      ),
    `${invoiceRows.length} invoice(s)`,
  );
  if (invoiceRows.length && poRows.length) {
    const paired = invoiceRows.some((inv) => poRows.some((po) => po.id === inv.purchaseOrderId));
    check('an invoice pairs back to its purchase order', paired);
  }

  await db.end();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exitCode = 1;
})().catch(async (error) => {
  console.error('probe failed:', error.message);
  process.exitCode = 1;
});
