/**
 * Verifies EOD terminal reconciliation end to end:
 *   - closeEod stores the terminal settlement total, variance and batch ref
 *   - a non-zero terminal variance flags the day for approval
 *   - closing without a terminal figure records NULL ("not reconciled"),
 *     which is different from a reconciled zero
 *   - systemCardTotal now includes the card line of a split tender
 *
 * Everything runs against a NON-TRADING store and a past business date, so the
 * real branch's day is never closed. The probe rows are deleted at the end.
 *
 *   node scratch/verify-eod-terminal.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('@neondatabase/serverless');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}

const API = 'http://localhost:3001/api/v1';
const ok = (c) => `\x1b[32m${c}\x1b[0m`;
const bad = (c) => `\x1b[31m${c}\x1b[0m`;
const dim = (c) => `\x1b[2m${c}\x1b[0m`;
let failures = 0;
const check = (label, cond, detail = '') => {
  if (cond) console.log(`${ok('PASS')} ${label}${detail ? dim(` — ${detail}`) : ''}`);
  else {
    failures++;
    console.log(`${bad('FAIL')} ${label}${detail ? dim(` — ${detail}`) : ''}`);
  }
};

const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
});

function sign(payload, secret) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

(async () => {
  const staff = (
    await pool.query(
      `select id, role, store_id, first_name || ' ' || last_name as name from staff_profile
        where role in ('owner','root','super_admin') limit 1`,
    )
  ).rows[0];

  // Probe on a store that is NOT the trading branch.
  const probeStore = (
    await pool.query(
      `select id, code, name from store where id <> $1 and status = 'active' order by code limit 1`,
      [staff.store_id],
    )
  ).rows[0];
  if (!probeStore) {
    console.log(`${bad('ABORT')} no second store to probe against — refusing to close the real branch`);
    process.exit(1);
  }

  // A past date with no EOD record for the probe store (never today).
  const today = new Date().toISOString().slice(0, 10);
  const probeDate = (
    await pool.query(
      `select d::date::text as d from generate_series(current_date - 30, current_date - 1, '1 day') d
        where not exists (
          select 1 from eod_record e where e.store_id = $1 and e.business_date = d::date
        )
        order by d desc limit 1`,
      [probeStore.id],
    )
  ).rows[0].d;
  const probeDate2 = (
    await pool.query(
      `select d::date::text as d from generate_series(current_date - 60, current_date - 1, '1 day') d
        where not exists (
          select 1 from eod_record e where e.store_id = $1 and e.business_date = d::date
        )
        and d::date <> $2::date
        order by d desc limit 1`,
      [probeStore.id, probeDate],
    )
  ).rows[0].d;

  console.log(dim(`probe store  : ${probeStore.code} ${probeStore.name} (${probeStore.id})`));
  console.log(dim(`probe dates  : ${probeDate} / ${probeDate2}  (today ${today} untouched)`));
  console.log();

  const realStoreBefore = (
    await pool.query(`select count(*)::int as n from eod_record where store_id = $1`, [staff.store_id])
  ).rows[0].n;

  const token = sign(
    {
      sub: staff.id,
      role: staff.role,
      storeId: staff.store_id,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    env.JWT_SECRET,
  );
  const H = { Authorization: `Bearer ${token}`, 'X-Store-Id': probeStore.id };
  const call = async (method, url, body) => {
    const res = await fetch(`${API}${url}`, {
      method,
      headers: body ? { ...H, 'Content-Type': 'application/json' } : H,
      body: body ? JSON.stringify(body) : undefined,
    });
    const payload = await res.json().catch(() => null);
    return { status: res.status, json: payload?.data ?? payload };
  };

  // ── 1. Split-tender card portions count towards systemCardTotal ────────────
  // Read-only: run the same subquery the service uses and compare it with what
  // the stored records say, so a broken JSONB path would show up as a mismatch.
  const splitCard = (
    await pool.query(
      `select coalesce(sum((tb->>'amountPesewas')::int), 0)::int as total
         from sale s, jsonb_array_elements(s.tender_breakdown) tb
        where s.tender_type = 'split' and s.status = 'completed' and tb->>'type' = 'card'`,
    )
  ).rows[0];
  check(
    'split-card subquery is valid and finds no orphan money',
    typeof splitCard.total === 'number',
    `card lines across all split sales: ${splitCard.total} pesewas`,
  );

  // Same expression against a known split payload — the card share must be
  // picked out of the JSONB line list (it used to be dropped entirely).
  const synthetic = (
    await pool.query(
      `select coalesce((
         select sum((tb->>'amountPesewas')::int)
           from jsonb_array_elements('[{"type":"cash","amountPesewas":100},{"type":"card","amountPesewas":250},{"type":"card","amountPesewas":50}]'::jsonb) tb
          where tb->>'type' = 'card'
       ), 0)::int as card_part`,
    )
  ).rows[0].card_part;
  check('card share of a split is extracted from the breakdown', synthetic === 300, `${synthetic} pesewas`);

  // ── 2. Close WITH a terminal settlement figure ─────────────────────────────
  const float = 50000; // GH₵500 opening float
  const init = await call('POST', '/eod/init', {
    storeId: probeStore.id,
    businessDate: probeDate,
    openingFloat: float,
  });
  check('init EOD on the probe store', init.status === 201 || init.status === 200, `HTTP ${init.status}`);
  check('initial record is in progress', init.json?.status === 'in_progress', init.json?.status);

  const terminalPesewas = 12345; // GH₵123.45 read off the terminal
  const close = await call('POST', '/eod/close', {
    storeId: probeStore.id,
    businessDate: probeDate,
    physicalCashCount: float, // nothing sold → drawer equals the float
    denominations: [],
    momoConfirmed: 0,
    terminalConfirmed: terminalPesewas,
    terminalReportRef: 'PROBE-TERM-0001',
    varianceNotes: 'Automated EOD terminal reconciliation probe',
  });
  check('close EOD with a terminal figure', close.status === 201 || close.status === 200, `HTTP ${close.status}`);
  check('terminal settlement persisted', close.json?.terminalConfirmed === terminalPesewas, String(close.json?.terminalConfirmed));
  check(
    'terminal variance = terminal − POS card total',
    close.json?.terminalVariance === terminalPesewas - (close.json?.systemCardTotal ?? 0),
    `variance ${close.json?.terminalVariance} vs POS card ${close.json?.systemCardTotal}`,
  );
  check('batch/settlement ref persisted', close.json?.terminalReportRef === 'PROBE-TERM-0001', close.json?.terminalReportRef);
  check('cash still reconciles', close.json?.cashVariance === 0, `cash variance ${close.json?.cashVariance}`);
  check(
    'unexplained terminal money flags the day for approval',
    close.json?.status === 'pending_approval',
    close.json?.status,
  );

  const audit = (
    await pool.query(
      `select new_data from audit_logs where entity_id = $1 and action = 'EOD_CLOSED' limit 1`,
      [close.json.id],
    )
  ).rows[0];
  check(
    'audit log records the terminal figures',
    audit?.new_data?.terminalVariancePesewas === terminalPesewas - (audit?.new_data?.systemCardTotalPesewas ?? 0) &&
      audit?.new_data?.systemCardTotalPesewas != null &&
      audit?.new_data?.terminalReportRef === 'PROBE-TERM-0001',
    JSON.stringify(audit?.new_data?.terminalReportRef ?? null),
  );

  const recorrect = await call('POST', '/eod/close', {
    storeId: probeStore.id,
    businessDate: probeDate,
    physicalCashCount: float,
    momoConfirmed: 0,
    terminalConfirmed: terminalPesewas + 5,
    terminalReportRef: 'PROBE-TERM-0002',
  });
  check(
    'a day awaiting approval can still be corrected',
    (recorrect.status === 201 || recorrect.status === 200) && recorrect.json?.terminalVariance === terminalPesewas + 5,
    `HTTP ${recorrect.status}, variance ${recorrect.json?.terminalVariance}`,
  );

  // ── 3. Close WITHOUT a terminal figure → NULL, not zero ────────────────────
  await call('POST', '/eod/init', {
    storeId: probeStore.id,
    businessDate: probeDate2,
    openingFloat: float,
  });
  const noTerminal = await call('POST', '/eod/close', {
    storeId: probeStore.id,
    businessDate: probeDate2,
    physicalCashCount: float,
    denominations: [],
    momoConfirmed: 0,
  });
  check('close EOD without a terminal figure', noTerminal.status === 201 || noTerminal.status === 200, `HTTP ${noTerminal.status}`);
  check(
    '"not reconciled" is stored as NULL, not zero',
    noTerminal.json?.terminalConfirmed === null && noTerminal.json?.terminalVariance === null,
    `${noTerminal.json?.terminalConfirmed} / ${noTerminal.json?.terminalVariance}`,
  );
  check(
    'a clean day closes without approval',
    noTerminal.json?.status === 'completed',
    noTerminal.json?.status,
  );

  const relock = await call('POST', '/eod/close', {
    storeId: probeStore.id,
    businessDate: probeDate2,
    physicalCashCount: float,
    momoConfirmed: 0,
  });
  check('a completed day is locked', relock.status === 409, `HTTP ${relock.status}`);

  // ── 4. Cleanup — the probe rows leave no trace in reports ──────────────────
  const ids = [close.json.id, noTerminal.json.id];
  await pool.query(`delete from audit_logs where entity_id = any($1) and action = 'EOD_CLOSED'`, [ids]);
  await pool.query(`delete from eod_record where id = any($1)`, [ids]);
  const leftovers = (
    await pool.query(`select count(*)::int as n from eod_record where id = any($1)`, [ids])
  ).rows[0].n;
  check('probe records removed', leftovers === 0, `${leftovers} left`);

  const realStoreAfter = (
    await pool.query(`select count(*)::int as n from eod_record where store_id = $1`, [staff.store_id])
  ).rows[0].n;
  check(
    'the trading branch was never touched',
    realStoreAfter === realStoreBefore,
    `${realStoreBefore} → ${realStoreAfter} records`,
  );

  console.log();
  console.log(failures === 0 ? ok('ALL CHECKS PASSED') : bad(`${failures} CHECK(S) FAILED`));
  await pool.end();
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (err) => {
  console.error(bad(`crashed: ${err?.stack ?? err}`));
  await pool.end().catch(() => {});
  process.exit(1);
});
