/* Read-only check of the numbers the storefront admin dashboard shows.
 * Signs a short-lived owner token and reproduces useAdminStats() exactly:
 *   storefront/orders (paid → revenue), customers?limit=1, inventory/products?limit=1
 *
 *   node scratch/check-admin-stats.cjs                 (local API)
 *   API_BASE=https://jadexpress-api-production.up.railway.app/api/v1 node scratch/check-admin-stats.cjs
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
const { Pool } = require('@neondatabase/serverless');
const pool = new Pool({ connectionString: env.DATABASE_URL });
const API = (process.env.API_BASE ?? 'http://localhost:3001/api/v1').replace(/\/$/, '');

function sign(payload) {
  const secret = env.JWT_SECRET;
  const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 }),
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const get = async (p, token) => {
  const res = await fetch(`${API}/${p}`, { headers: { Authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => null);
  return { status: res.status, body: json?.data ?? json };
};

(async () => {
  const { rows } = await pool.query(
    "select id, first_name, role, store_id from staff_profile where role = 'owner' limit 1",
  );
  const owner = rows[0];
  if (!owner) throw new Error('no owner row');
  const token = sign({ sub: owner.id, role: owner.role, storeId: owner.store_id });
  console.log(`API ${API}  as ${owner.first_name} (${owner.role})`);

  const orders = await get('storefront/orders', token);
  const list = Array.isArray(orders.body) ? orders.body : [];
  const paid = list.filter((o) => o.paymentStatus === 'paid');
  const revenuePesewas = paid.reduce((s, o) => s + (o.totalPesewas ?? 0), 0);

  console.log(`\nstorefront/orders → HTTP ${orders.status}, ${list.length} row(s)`);
  console.log(`  paid: ${paid.length}   revenue: GHS ${(revenuePesewas / 100).toFixed(2)}`);
  console.log(
    '  latest:',
    list.slice(0, 3).map((o) => `${o.orderNumber} ${o.paymentStatus}/${o.status} ${o.totalPesewas}`).join(' | ') || '(none)',
  );

  for (const p of ['customers?limit=1&page=1', 'inventory/products?limit=1&page=1', 'storefront/admin/inbox?limit=1&page=1']) {
    const r = await get(p, token);
    const total = r.body?.meta?.total ?? r.body?.meta?.unreadCount ?? r.body?.length ?? '?';
    console.log(`${p} → HTTP ${r.status}, total=${total}`);
  }

  const db = await pool.query(
    "select count(*)::int as n, count(*) filter (where payment_status='paid')::int as paid, coalesce(sum(total_pesewas) filter (where payment_status='paid'),0)::int as paid_pesewas from storefront_order",
  );
  console.log('\nDB storefront_order:', db.rows[0]);
  await pool.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
