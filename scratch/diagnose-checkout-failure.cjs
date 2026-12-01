// Read-only: what happened to the last few storefront checkout attempts?
// Usage: node api/scratch/diagnose-checkout-failure.cjs
const fs = require('fs');
const path = require('path');
const { Pool } = require('@neondatabase/serverless');

const envPath = path.join(__dirname, '..', '.env');
const env = fs.readFileSync(envPath, 'utf8');
const url = (env.match(/^DATABASE_URL=(.*)$/m) || [])[1]?.trim();
if (!url) throw new Error('DATABASE_URL not found in api/.env');

const pool = new Pool({ connectionString: url });

(async () => {
  try {
    const orders = await pool.query(`
      SELECT order_number, email, status, payment_status, payment_gateway,
             payment_reference, total_pesewas, created_at, updated_at
      FROM storefront_order
      ORDER BY created_at DESC
      LIMIT 10
    `);
    console.log('\n== last 10 storefront orders ==');
    console.table(orders.rows);

    const intents = await pool.query(`
      SELECT reference, channel, status, amount_pesewas, gateway_order_ref,
             storefront_order_id, sale_id, failure_reason, created_at, updated_at
      FROM payment_intent
      ORDER BY created_at DESC
      LIMIT 10
    `);
    console.log('\n== last 10 payment intents ==');
    console.table(intents.rows);

    const stores = await pool.query(`
      SELECT id, code, name, status FROM store ORDER BY code
    `);
    console.log('\n== stores ==');
    console.table(stores.rows);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
