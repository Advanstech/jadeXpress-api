/**
 * Probe the endpoints the Flutter manager app consumes and print the *shape*
 * of each response (top-level keys, first-row keys) so the Dart mappers can be
 * checked against reality instead of guesses. Read-only.
 *
 *   node scratch/probe-mobile-api.cjs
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

function shape(body) {
  const data = body && body.success === true ? body.data : body;
  if (Array.isArray(data)) {
    return `array(${data.length}) firstKeys=${data[0] ? Object.keys(data[0]).join(',') : '-'}`;
  }
  if (data && typeof data === 'object') {
    const keys = Object.keys(data);
    const first = Array.isArray(data.data) && data.data[0] ? Object.keys(data.data[0]).join(',') : null;
    return `object keys=${keys.join(',')}${first ? ` data[0]=${first}` : ''}`;
  }
  return `${typeof data}: ${String(data).slice(0, 80)}`;
}

(async () => {
  const db = new Client({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await db.connect();
  const { rows } = await db.query(
    `select id, first_name, last_name, role, store_id
       from staff_profile
      where role in ('owner','root','super_admin') and is_active = true
      order by created_at limit 3`,
  );
  await db.end();
  if (!rows.length) throw new Error('No owner staff row');
  const owner = rows[0];
  console.log('owner:', owner.role, owner.first_name, owner.last_name, owner.store_id);

  const token = sign({ sub: owner.id, role: owner.role, storeId: owner.store_id }, env.JWT_SECRET);

  const endpoints = [
    'dashboard/kpis',
    'branches',
    'sales?page=1&limit=2',
    'eod?page=1&limit=2',
    'refunds?page=1&limit=2',
    'expenses?page=1&limit=2',
    'suppliers/purchase-orders/store?page=1&limit=2',
    'payment-authorizations?status=pending',
    'inventory/transfers',
    'payments/gateway/capabilities',
  ];

  for (const p of endpoints) {
    try {
      const { status, body } = await get(p, token, owner.store_id);
      console.log(`\n${p}\n  HTTP ${status} ${shape(body)}`);
      if (body && body.success === true) {
        const data = body.data;
        const first = Array.isArray(data) ? data[0] : Array.isArray(data?.data) ? data.data[0] : null;
        if (first) console.log('  row:', JSON.stringify(first).slice(0, 420));
        else if (data && typeof data === 'object') console.log('  body:', JSON.stringify(data).slice(0, 320));
      }
    } catch (err) {
      console.log(`\n${p}\n  ERROR ${err.message}`);
    }
  }
})();
