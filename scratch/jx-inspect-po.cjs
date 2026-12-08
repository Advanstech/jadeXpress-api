const { Client } = require('pg');
const fs = require('fs');
const env = fs.readFileSync('../.env', 'utf8');
const url = env.match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
(async () => {
  await c.connect();
  const po = await c.query("SELECT * FROM purchase_order WHERE reference='PO-MW3MF3HA' OR invoice_number='005128'");
  console.log('PO rows:', po.rows.length);
  for (const r of po.rows) console.log(JSON.stringify(r));
  if (po.rows[0]) {
    const items = await c.query('SELECT * FROM purchase_order_item WHERE purchase_order_id=$1', [po.rows[0].id]);
    console.log('--- PO ITEMS ---');
    for (const r of items.rows) console.log(JSON.stringify(r));
    const inv = await c.query("SELECT * FROM supplier_invoice WHERE invoice_number='005128'");
    console.log('--- INVOICES ---');
    for (const r of inv.rows) console.log(JSON.stringify(r));
  }
  await c.end();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
