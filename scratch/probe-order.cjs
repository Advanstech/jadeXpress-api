/**
 * Scratch helper for UI checks: inserts a probe storefront order straight into
 * the DB (no checkout, no stock movement) and deletes it again.
 *
 *   node scratch/probe-order.cjs create
 *   node scratch/probe-order.cjs delete <id>
 */
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('@neondatabase/serverless');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}

const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 1 });

(async () => {
  const [action, id] = process.argv.slice(2);

  if (action === 'delete') {
    await pool.query(`delete from storefront_order where id = $1`, [id]);
    console.log(JSON.stringify({ deleted: id }));
    await pool.end();
    return;
  }

  const staff = (
    await pool.query(`select id, store_id from staff_profile where role in ('owner','root','super_admin') limit 1`)
  ).rows[0];
  const stamp = Date.now();
  const orderNumber = `JX-PROBE-${stamp}`;
  const email = `probe+courier-${stamp}@jadexpress.test`;
  const now = new Date().toISOString();

  const row = (
    await pool.query(
      `insert into storefront_order
         (order_number, email, store_id, status, payment_status,
          subtotal_pesewas, shipping_fee_pesewas, total_pesewas, currency,
          shipping_address, timeline)
       values ($1,$2,$3,'processing','paid',12500,0,12500,'GHS',$4::jsonb,$5::jsonb)
       returning id`,
      [
        orderNumber,
        email,
        staff.store_id,
        JSON.stringify({
          recipientName: 'Probe Customer',
          phone: '0200000000',
          email,
          country: 'Ghana',
          region: 'Greater Accra',
          city: 'Accra',
          street: '1 Probe Street',
          deliveryBranch: 'Dzorwulu Branch',
        }),
        JSON.stringify([
          { status: 'pending', note: 'Order placed', createdAt: now },
          { status: 'processing', note: 'Payment confirmed', createdAt: now },
        ]),
      ],
    )
  ).rows[0];

  await pool.query(
    `insert into storefront_order_item (order_id, name, price_pesewas, quantity)
     values ($1, 'Probe Item', 12500, 1)`,
    [row.id],
  );

  console.log(JSON.stringify({ id: row.id, orderNumber, email }));
  await pool.end();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
