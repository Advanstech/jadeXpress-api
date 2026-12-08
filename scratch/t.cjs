const { Client } = require('pg');
const fs = require('fs');
const url = fs.readFileSync('../.env', 'utf8').match(/DATABASE_URL=(.+)/)[1].trim().replace(/^["']|["']$/g, '');
const c = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
(async () => {
  await c.connect();
  const r = await c.query("SELECT action, entity_type, changeset::text AS cs FROM audit_log WHERE entity_id='eef2cae7-d7ac-4c2c-bb59-39d4a7cc0827' ORDER BY created_at DESC LIMIT 3");
  console.log('audit rows:', r.rows.length);
  for (const x of r.rows) console.log(x.action, x.entity_type, '|', x.cs.slice(0, 120));
  await c.end();
})();
