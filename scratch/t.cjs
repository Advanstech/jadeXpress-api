const { Client } = require('pg');
const fs = require('fs');
const url = fs.readFileSync('../.env', 'utf8').match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, args) => (await c.query(sql, args)).rows;
(async () => {
  await c.connect();
  const o = await q(`SELECT o.id, o.order_number, o.status, o.payment_status, o.total_pesewas, o.payment_method, o.created_at, o.paid_at FROM storefront_order o WHERE o.id='f4caf9f0-ef13-4b2e-a' OR o.id IN (SELECT storefront_order_id FROM payment_intent WHERE id IN (SELECT id FROM payment_intent WHERE reference='PI-1797969441540-B771ED5D')) LIMIT 5`).catch(async e => {
    return q(`SELECT id FROM payment_intent WHERE reference='PI-1797969441540-B771ED5D'`);
  });
  console.log(JSON.stringify(o));
  const pi = await q(`SELECT storefront_order_id, sale_id, amount_pesewas, currency_code, created_at, captured_at FROM payment_intent WHERE reference='PI-1797969441540-B771ED5D'`);
  console.log('intent:', JSON.stringify(pi));
  if (pi[0]?.storefront_order_id) {
    const cols = await q("SELECT column_name FROM information_schema.columns WHERE table_name='storefront_order' ORDER BY ordinal_position");
    console.log('order cols:', cols.map(r=>r.column_name).join(','));
    const ord = await q('SELECT * FROM storefront_order WHERE id=$1', [pi[0].storefront_order_id]);
    console.log('order:', JSON.stringify(ord[0]).slice(0, 900));
  }
  await c.end();
})();
