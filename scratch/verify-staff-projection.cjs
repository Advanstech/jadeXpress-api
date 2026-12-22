/**
 * The staff-row leak, in the three read paths that still had it.
 *
 * `staff_profile` holds PIN and password hashes, the PIN lock counters, the
 * default salary, SSNIT/TIN, bank and mobile-money numbers and next of kin.
 * Embedding a person with `with: { staff: true }` — or spreading a row that
 * already embedded one — sends all of that to any device that can open the
 * screen. GET /sales was fixed first; this probe covers:
 *
 *   GET  /expenses            → recordedBy
 *   GET  /expenses/:id        → recordedBy
 *   GET  /payroll/cycles      → processedBy
 *   GET  /payroll/cycles/:id  → processedBy + payslips[].staff
 *   GET  /staff/audit/all     → staff
 *
 * It also checks the other direction: the fields those screens legitimately
 * read (a name, a role, the payslip's bank account) must still be there, so a
 * projection cannot quietly break a page.
 *
 * Read-only against real rows wherever they exist. If this branch has no
 * expense or no cycle yet, the probe inserts its own rows by SQL and deletes
 * them again in a finally — no ledger, stock or money movement is involved.
 *
 *   node scratch/verify-staff-projection.cjs
 *   API_BASE=http://localhost:3002/api/v1 node scratch/verify-staff-projection.cjs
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

const API = (process.env.API_BASE ?? 'http://localhost:3001/api/v1').replace(/\/$/, '');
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

const pool = new Pool({ connectionString: env.DATABASE_URL, ssl: { rejectUnauthorized: false }, max: 2 });

function sign(payload, secret) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/** The identity allow-list (src/common/utils/staff-projection.ts). */
const BRIEF_KEYS = ['id', 'firstName', 'lastName', 'role', 'avatarUrl'];
/** The payslip allow-list: the brief plus where the money goes. */
const PAYROLL_EXTRA = [
  'email',
  'phone',
  'employmentType',
  'employmentDate',
  'ssnitNumber',
  'tinNumber',
  'bankName',
  'bankAccountName',
  'bankAccountNumber',
  'bankBranch',
  'mobileMoneyProvider',
  'mobileMoneyNumber',
];
const PAYROLL_KEYS = [...BRIEF_KEYS, ...PAYROLL_EXTRA];

/** Must never appear anywhere in a response, at any depth. */
const FORBIDDEN = [
  'pinHash',
  'pinLength',
  'passwordHash',
  'requiresPinChange',
  'requiresPasswordChange',
  'failedPinAttempts',
  'pinLockedUntil',
  'biometricEnabled',
  'idDocumentUrl',
  'permissionsOverride',
  'nextOfKinName',
  'nextOfKinPhone',
  'nextOfKinRelationship',
  // NOTE: `basicSalaryPesewas` is deliberately not here — the PAYSLIP row has
  // that column of its own and the print view reads it. The staff copy is
  // caught by the allow-list check on every embedded person object.
];

/** Walks the whole payload, so a `...row` spread cannot hide one. */
function findLeaks(node, trail = '') {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => findLeaks(item, `${trail}[${i}]`));
  }
  const hits = Object.keys(node)
    .filter((key) => FORBIDDEN.includes(key))
    .map((key) => `${trail}.${key}`);
  for (const [key, value] of Object.entries(node)) {
    hits.push(...findLeaks(value, `${trail}.${key}`));
  }
  return hits;
}

/**
 * One embedded person object: no column outside the allow-list, and the name
 * the screen renders actually present.
 */
function checkEmbedded(label, person, allowed) {
  if (!person) return check(`${label} — no row to inspect`, false, 'the response had no embedded staff object');
  const keys = Object.keys(person);
  const extra = keys.filter((k) => !allowed.includes(k));
  check(`${label} exposes only the allow-list`, extra.length === 0, extra.length ? `extra: ${extra.join(', ')}` : keys.join(', '));
  check(
    `${label} still carries the name the screen reads`,
    typeof person.firstName === 'string' && typeof person.lastName === 'string',
    `${person.firstName ?? ''} ${person.lastName ?? ''}`.trim() || '(blank)',
  );
}

const rowsOf = (json) => (Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : []);

(async () => {
  console.log(dim(`API: ${API}`));
  const staff = (
    await pool.query(
      `select id, role, store_id, first_name, last_name from staff_profile
        where role in ('owner','root','super_admin') limit 1`,
    )
  ).rows[0];
  if (!staff) throw new Error('no owner/root staff row to sign with');
  console.log(dim(`as: ${staff.first_name} ${staff.last_name} (${staff.role}) · store ${staff.store_id}`));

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
  const H = { Authorization: `Bearer ${token}`, 'X-Store-Id': staff.store_id };
  const call = async (method, url, body) => {
    const res = await fetch(`${API}${url}`, {
      method,
      headers: body === undefined ? H : { ...H, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await res.json().catch(() => null);
    return { status: res.status, json: payload?.data ?? payload };
  };

  const cleanup = [];
  try {
    // ── 1. Expenses ────────────────────────────────────────────────────────
    let list = await call('GET', '/expenses?limit=5');
    check('GET /expenses answers', list.status === 200, `status ${list.status}`);
    let expenses = rowsOf(list.json);
    if (expenses.length === 0) {
      // Nothing recorded in this branch yet — make one row so the check is real.
      const category = (await pool.query(`select id from expense_categories limit 1`)).rows[0];
      if (category) {
        const inserted = (
          await pool.query(
            `insert into expense (store_id, category_id, description, amount_pesewas, recorded_by_id)
             values ($1, $2, 'PROBE staff projection — delete me', 100, $3) returning id`,
            [staff.store_id, category.id, staff.id],
          )
        ).rows[0];
        cleanup.push(() => pool.query(`delete from expense where id = $1`, [inserted.id]));
        list = await call('GET', '/expenses?limit=5');
        expenses = rowsOf(list.json);
      }
    }
    check('an expense row is available to inspect', expenses.length > 0, `${expenses.length} rows`);
    check('GET /expenses leaks no private staff column', findLeaks(list.json).length === 0, findLeaks(list.json).join(', '));
    const withStaff = expenses.find((e) => e.recordedBy);
    check('the list still names who logged it', !!withStaff && !!withStaff.staffName, withStaff?.staffName ?? '(none)');
    checkEmbedded('expenses[].recordedBy', withStaff?.recordedBy, BRIEF_KEYS);
    check(
      'the flattened loggedBy the table renders is intact',
      !!withStaff?.loggedBy?.id && !!withStaff?.loggedBy?.name,
      withStaff?.loggedBy?.name ?? '(missing)',
    );

    const detailRow = withStaff ?? expenses[0];
    if (detailRow) {
      const one = await call('GET', `/expenses/${detailRow.id}`);
      check('GET /expenses/:id answers', one.status === 200, `status ${one.status}`);
      check('GET /expenses/:id leaks no private staff column', findLeaks(one.json).length === 0, findLeaks(one.json).join(', '));
      checkEmbedded('expense.recordedBy', one.json?.recordedBy, BRIEF_KEYS);
    }

    // ── 2. Payroll cycle + its payslips ────────────────────────────────────
    // A live cycle with no processor and no payslips proves nothing, so the
    // probe builds a draft one that has both and deletes it afterwards — the
    // payslip goes with it by cascade, totals stay 0, nothing is ledgered.
    const probeCycle = (
      await pool.query(
        `insert into payroll_cycle (store_id, period_month, period_year, status, processed_by_id)
         values ($1, 1, 2099, 'draft', $2) returning id`,
        [staff.store_id, staff.id],
      )
    ).rows[0];
    cleanup.push(() => pool.query(`delete from payroll_cycle where id = $1`, [probeCycle.id]));
    await pool.query(
      `insert into payslip (payroll_cycle_id, staff_id, store_id, basic_salary_pesewas, net_pay_pesewas, status)
       values ($1, $2, $3, 1000, 1000, 'pending')`,
      [probeCycle.id, staff.id, staff.store_id],
    );

    const cycles = await call('GET', '/payroll/cycles');
    check('GET /payroll/cycles answers', cycles.status === 200, `status ${cycles.status}`);
    check('GET /payroll/cycles leaks no private staff column', findLeaks(cycles.json).length === 0, findLeaks(cycles.json).join(', '));
    const probeRow = rowsOf(cycles.json).find((c) => c.id === probeCycle.id);
    check('the probe cycle is listed', !!probeRow, probeRow ? `period ${probeRow.periodMonth}/${probeRow.periodYear}` : '(missing)');
    checkEmbedded('cycles[].processedBy', probeRow?.processedBy, BRIEF_KEYS);

    const detail = await call('GET', `/payroll/cycles/${probeCycle.id}`);
    check('GET /payroll/cycles/:id answers', detail.status === 200, `status ${detail.status}`);
    check('the cycle detail leaks no private staff column', findLeaks(detail.json).length === 0, findLeaks(detail.json).slice(0, 4).join(', '));
    checkEmbedded('cycle.processedBy', detail.json?.processedBy, BRIEF_KEYS);

    const slips = Array.isArray(detail.json?.payslips) ? detail.json.payslips : [];
    check('the cycle detail carries its payslips', slips.length > 0, `${slips.length} payslips`);
    const slipStaff = slips.find((s) => s.staff)?.staff;
    checkEmbedded('payslips[].staff', slipStaff, PAYROLL_KEYS);
    // The print view is the reason payroll gets a wider list than the brief.
    for (const column of ['bankName', 'bankAccountNumber', 'mobileMoneyProvider', 'mobileMoneyNumber', 'ssnitNumber', 'tinNumber']) {
      check(`the payslip print view can still read staff.${column}`, column in (slipStaff ?? {}));
    }

    // ── 3. Activity feed ───────────────────────────────────────────────────
    const audit = await call('GET', '/staff/audit/all?limit=10');
    check('GET /staff/audit/all answers', audit.status === 200, `status ${audit.status}`);
    const logs = rowsOf(audit.json);
    check('the activity feed has rows', logs.length > 0, `${logs.length} events`);
    check('the activity feed leaks no private staff column', findLeaks(audit.json).length === 0, findLeaks(audit.json).slice(0, 4).join(', '));
    const logWithStaff = logs.find((l) => l.staff);
    checkEmbedded('audit.staff', logWithStaff?.staff, BRIEF_KEYS);
    check(
      'the feed still hydrates the actor and their role',
      !!logWithStaff?.staff?.firstName && !!logWithStaff?.staff?.role,
      `${logWithStaff?.staff?.firstName ?? ''} · ${logWithStaff?.staff?.role ?? ''}`,
    );
  } finally {
    for (const undo of cleanup.reverse()) {
      await undo().catch((e) => console.log(bad(`cleanup failed: ${e.message}`)));
    }
    await pool.end();
  }

  console.log(failures === 0 ? ok('\nall checks passed') : bad(`\n${failures} failed`));
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error(bad(e.stack || e.message));
  await pool.end().catch(() => {});
  process.exit(1);
});
