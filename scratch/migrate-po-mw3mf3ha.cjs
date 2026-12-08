// Migration: PO-MW3MF3HA / invoice 005128 (Angels Beauty Supplies) ISR -> DZW
const { Client } = require('pg');
const fs = require('fs');
const url = fs.readFileSync('../.env', 'utf8').match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const ISR = '6bcb4419-9438-42f9-8d20-6d9c2b47fc58';
const DZW = '6b876c00-664c-4472-bf3d-db7ec7f51d6c';
const PO = 'eef2cae7-d7ac-4c2c-bb59-39d4a7cc0827';
const HANNAH = '3e5a1fa7-8489-4364-a0aa-71bdb46cb759';
const LEDGER = '9c46fca8-b11c-418e-ac99-19f79052d977';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupFile = `po-mw3mf3ha-backup-${stamp}.json`;
const revertFile = `po-mw3mf3ha-REVERT-${stamp}.cjs`;
const q = async (sql, args) => (await c.query(sql, args)).rows;
(async () => {
  await c.connect();
  // ---------- 1. BACKUP ----------
  const backup = {
    purchase: await q('SELECT * FROM purchase WHERE id=$1', [PO]),
    purchase_items: await q('SELECT * FROM purchase_item WHERE purchase_order_id=$1', [PO]),
    batches: await q('SELECT * FROM stock_batch WHERE purchase_order_id=$1', [PO]),
    ledger: await q('SELECT * FROM ledger_entry WHERE id=$1', [LEDGER]),
    stock_items: [],
    movements_before: [],
  };
  const pids = backup.purchase_items.map(i => i.product_id);
  for (const pid of pids) {
    backup.stock_items.push(...await q('SELECT * FROM stock_item WHERE product_id=$1 AND store_id IN ($2,$3)', [pid, ISR, DZW]));
  }
  fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2));
  console.log('backup written:', backupFile, '| stock_item rows captured:', backup.stock_items.length);

  // ---------- 2. REVERT SCRIPT ----------
  fs.writeFileSync(revertFile, `// REVERT of PO-MW3MF3HA migration. Run: node ${revertFile}
const { Client } = require('pg');
const fs = require('fs');
const url = fs.readFileSync('../.env', 'utf8').match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const backup = JSON.parse(fs.readFileSync('${backupFile}', 'utf8'));
const ISR = '${ISR}', DZW = '${DZW}', PO = '${PO}';
(async () => {
  await c.connect();
  await c.query('BEGIN');
  try {
    await c.query('UPDATE purchase SET store_id=$1 WHERE id=$2', [ISR, PO]);
    await c.query("UPDATE ledger_entry SET store_id=$1 WHERE reference_type='purchase_invoice' AND reference_id=$2", [ISR, PO]);
    await c.query('UPDATE stock_batch SET store_id=$1 WHERE purchase_order_id=$2', [ISR, PO]);
    // delete migration movements + audit rows
    await c.query("DELETE FROM stock_movement WHERE reference_type='branch_migration' AND reference_id=$1", [PO]);
    await c.query("DELETE FROM audit_log WHERE action='update' AND entity_type='purchase' AND entity_id=$1 AND changeset::text ILIKE '%Branch migration%'", [PO]);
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
`);
  console.log('revert script written:', revertFile);

  // ---------- 3. MIGRATION ----------
  await c.query('BEGIN');
  try {
    const before = {};
    for (const pid of pids) {
      before[pid] = {};
      for (const row of await q('SELECT store_id, quantity_on_hand FROM stock_item WHERE product_id=$1 AND store_id IN ($2,$3)', [pid, ISR, DZW])) {
        before[pid][row.store_id] = row.quantity_on_hand;
      }
    }

    await c.query('UPDATE purchase SET store_id=$1, updated_at=now() WHERE id=$2', [DZW, PO]);
    await c.query('UPDATE ledger_entry SET store_id=$1 WHERE id=$2', [DZW, LEDGER]);
    await c.query('UPDATE stock_batch SET store_id=$1 WHERE purchase_order_id=$2', [DZW, PO]);

    for (const item of backup.purchase_items) {
      const pid = item.product_id, qty = item.quantity_received, cost = item.unit_cost_pesewas;
      const note = 'Branch migration PO-MW3MF3HA invoice 005128 ISR->DZW';
      // ISR out
      const isrRow = await q('SELECT quantity_on_hand FROM stock_item WHERE product_id=$1 AND store_id=$2', [pid, ISR]);
      const isrBefore = isrRow[0]?.quantity_on_hand ?? 0;
      await c.query("INSERT INTO stock_movement (product_id,store_id,type,quantity_change,quantity_before,quantity_after,cost_price_pesewas,reference_type,reference_id,performed_by_id,notes) VALUES ($1,$2,'adjustment_out',$3,$4,$5,$6,'branch_migration',$7,$8,$9)",
        [pid, ISR, -qty, isrBefore, isrBefore - qty, cost, PO, HANNAH, note]);
      if (isrRow.length) {
        await c.query('UPDATE stock_item SET quantity_on_hand=quantity_on_hand-$1, last_movement_at=now(), updated_at=now() WHERE product_id=$2 AND store_id=$3', [qty, pid, ISR]);
      }
      // DZW in
      const dzwRow = await q('SELECT quantity_on_hand FROM stock_item WHERE product_id=$1 AND store_id=$2', [pid, DZW]);
      const dzwBefore = dzwRow[0]?.quantity_on_hand ?? 0;
      await c.query("INSERT INTO stock_movement (product_id,store_id,type,quantity_change,quantity_before,quantity_after,cost_price_pesewas,reference_type,reference_id,performed_by_id,notes) VALUES ($1,$2,'adjustment_in',$3,$4,$5,$6,'branch_migration',$7,$8,$9)",
        [pid, DZW, qty, dzwBefore, dzwBefore + qty, cost, PO, HANNAH, note]);
      if (dzwRow.length) {
        await c.query('UPDATE stock_item SET quantity_on_hand=quantity_on_hand+$1, last_movement_at=now(), updated_at=now() WHERE product_id=$2 AND store_id=$3', [qty, pid, DZW]);
      } else {
        await c.query('INSERT INTO stock_item (product_id,store_id,quantity_on_hand,quantity_reserved,quantity_on_order,last_movement_at,updated_at) VALUES ($1,$2,$3,0,0,now(),now())', [pid, DZW, qty]);
      }
      console.log('moved', qty, 'of', pid.slice(0,8), '| ISR', isrBefore, '->', isrBefore - qty, '| DZW', dzwBefore, '->', dzwBefore + qty);
    }

    // audit log
    const changeset = JSON.stringify({
      action_detail: 'Migrated purchase order + invoice 005128 + batches + stock + AP ledger from ISR to DZW',
      purchase_id: PO, po_number: 'PO-MW3MF3HA', invoice_number: '005128',
      from_store: ISR, to_store: DZW,
      backup_file: backupFile, revert_script: revertFile,
      stock_before: before,
    });
    await c.query("INSERT INTO audit_log (store_id,staff_id,action,entity_type,entity_id,changeset) VALUES ($1,$2,'update','purchase',$3,$4)", [DZW, HANNAH, PO, changeset]);

    await c.query('COMMIT');
    console.log('COMMITTED.');
  } catch (e) {
    await c.query('ROLLBACK');
    console.error('MIGRATION FAILED, rolled back:', e.message);
    process.exit(1);
  }
  await c.end();
})();
