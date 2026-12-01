// Read-only: where does the storefront's fulfilment store actually hold stock?
// Usage: node api/scratch/diagnose-fulfilment-store.cjs [searchText]
const fs = require('fs');
const path = require('path');
const { Pool } = require('@neondatabase/serverless');

const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
const url = (env.match(/^DATABASE_URL=(.*)$/m) || [])[1]?.trim();
const pool = new Pool({ connectionString: url });

const search = process.argv[2] || 'Arencia Retinal';

(async () => {
  try {
    // No ORDER BY here on purpose: this is exactly how the API picks the store
    // (resolveFulfilmentStoreId -> first active row, limit 1).
    const first = await pool.query(
      `SELECT id, code, name FROM store WHERE status = 'active' LIMIT 1`,
    );
    console.log('\nAPI fulfilment store (first active, unordered):', first.rows[0]);

    const stores = await pool.query(`SELECT id, code, name, status FROM store ORDER BY status, code`);
    console.table(stores.rows);

    const prod = await pool.query(
      `SELECT id, name, status, selling_price_pesewas FROM product WHERE name ILIKE $1 ORDER BY name`,
      [`%${search}%`],
    );
    console.log(`\nProducts matching "${search}":`);
    console.table(prod.rows.map((p) => ({ ...p, selling_price_pesewas: Number(p.selling_price_pesewas) })));

    if (prod.rows.length) {
      const ids = prod.rows.map((p) => p.id);
      const stock = await pool.query(
        `SELECT s.code AS store, si.quantity_on_hand, si.quantity_reserved
           FROM stock_item si JOIN store s ON s.id = si.store_id
          WHERE si.product_id = ANY($1::uuid[])
          ORDER BY s.code`,
        [ids],
      );
      console.log('\nStock per store for those products:');
      console.table(stock.rows);
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
