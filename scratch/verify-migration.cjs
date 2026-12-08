const { Client } = require('pg');
const fs = require('fs');
const url = fs.readFileSync('../.env', 'utf8').match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
const q = async (sql, args) => (await c.query(sql, args)).rows;
const ISR = '6bcb4419-9438-42f9-8d20-6d9c2b47fc58';
const DZW = '6b876c00-664c-4472-bf3d-db7ec7f51d6c';
const PO = 'eef2cae7-d7ac-4c2c-bb59-39d4a7cc0827';
const lbl = s => s === ISR ? 'ISR' : s === DZW ? 'DZW' : '???';
(async () => {
  await c.connect();
  const po = await q('SELECT store_id, status, total_pesewas, payment_status FROM purchase WHERE id=$1', [PO]);
  console.log('1. purchase store:', lbl(po[0].store_id), '| status', po[0].status, '| total', po[0].total_pesewas/100, '| pay', po[0].payment_status);
  const le = await q('SELECT store_id FROM ledger_entry WHERE reference_id=$1', [PO]);
  console.log('2. AP ledger store:', lbl(le[0].store_id), '| rows:', le.length);
  const ba = await q('SELECT store_id, count(*), sum(quantity_remaining) FROM stock_batch WHERE purchase_order_id=$1 GROUP BY store_id', [PO]);
  console.log('3. batches:', ba.map(r => lbl(r.store_id) + ' x' + r.count + ' remaining ' + r.sum).join(', '));
  const pids = ['55e195b6-ff32-4923-99d1-b978f1eb2dab','58ed205f-d8d1-4806-8861-15c9b5171a3b','5d932664-18dc-4323-b965-04b057351497','e836cdc5-d808-4fb9-b765-5e9cf053dd3e'];
  for (const pid of pids) {
    const p = await q('SELECT name FROM product WHERE id=$1', [pid]);
    const si = await q('SELECT store_id, quantity_on_hand FROM stock_item WHERE product_id=$1 AND store_id IN ($2,$3) ORDER BY store_id', [pid, ISR, DZW]);
    console.log('4. ' + p[0].name.slice(0, 40) + ':', si.map(s => lbl(s.store_id) + '=' + s.quantity_on_hand).join(' '));
  }
  const mv = await q("SELECT count(*) FROM stock_movement WHERE reference_type='branch_migration' AND reference_id=$1", [PO]);
  console.log('5. migration movements:', mv[0].count, '(expect 8)');
  const au = await q("SELECT count(*) FROM audit_log WHERE entity_type='purchase' AND entity_id=$1 AND changeset::text ILIKE '%Branch migration%'", [PO]);
  console.log('6. audit entries:', au[0].count);
  // ledger consistency: ISR stock should equal ledger tail
  const drift = await q(`SELECT count(*) AS n FROM stock_item si WHERE si.store_id IN ($1,$2) AND si.quantity_on_hand != COALESCE((SELECT quantity_after FROM stock_movement sm WHERE sm.product_id=si.product_id AND sm.store_id=si.store_id ORDER BY sm.created_at DESC LIMIT 1), 0)`, [ISR, DZW]);
  console.log('7. ledger drift rows both branches:', drift[0].n, '(0 = consistent; pre-ledger seeds may legitimately differ)');
  await c.end();
})();
