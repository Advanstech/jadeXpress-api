// REVERT of PO-MW3MF3HA migration. Run: node po-mw3mf3ha-REVERT-2026-12-08T17-14-01-052Z.cjs
const { Client } = require('pg');
const fs = require('fs');
const url = fs.readFileSync('../.env', 'utf8').match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const backup = JSON.parse(fs.readFileSync('po-mw3mf3ha-backup-2026-12-08T17-14-01-052Z.json', 'utf8'));
const ISR = '6bcb4419-9438-42f9-8d20-6d9c2b47fc58', DZW = '6b876c00-664c-4472-bf3d-db7ec7f51d6c', PO = 'eef2cae7-d7ac-4c2c-bb59-39d4a7cc0827';
(async () => {
  await c.connect();
  await c.query('BEGIN');
  try {
    await c.query('UPDATE purchase SET store_id=$1 WHERE id=$2', [ISR, PO]);
    await c.query("UPDATE ledger_entry SET store_id=$1 WHERE reference_type='purchase_invoice' AND reference_id=$2", [ISR, PO]);
    await c.query('UPDATE stock_batch SET store_id=$1 WHERE purchase_order_id=$2', [ISR, PO]);
    // delete migration movements + audit rows
    await c.query("DELETE FROM stock_movement WHERE reference_type='branch_migration' AND reference_id=$1", [PO]);
    await c.query("DELETE FROM audit_log WHERE action='update' AND entity_type='purchase' AND entity_id=$1 AND changeset::text ILIKE '%Migrated purchase order%'", [PO]);
    // restore stock_item rows exactly as backed up
    for (const pid of backup.purchase_items.map(i => i.product_id)) {
      await c.query('DELETE FROM stock_item WHERE product_id=$1 AND store_id IN ($2,$3)', [pid, ISR, DZW]);
    }
    for (const row of backup.stock_items) {
      await c.query('INSERT INTO stock_item (id,product_id,store_id,quantity_on_hand,quantity_reserved,quantity_on_order,reorder_point_override,reorder_qty_override,selling_price_override,last_count_date,last_movement_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [row.id,row.product_id,row.store_id,row.quantity_on_hand,row.quantity_reserved,row.quantity_on_order,row.reorder_point_override,row.reorder_qty_override,row.selling_price_override,row.last_count_date,row.last_movement_at,row.updated_at]);
    }
    await c.query('COMMIT');
    console.log('REVERTED: PO-MW3MF3HA is back on ISR.');
  } catch (e) { await c.query('ROLLBACK'); console.error('REVERT FAILED, rolled back:', e.message); process.exit(1); }
  await c.end();
})();
