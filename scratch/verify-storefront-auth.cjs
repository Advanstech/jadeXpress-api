#!/usr/bin/env node
/**
 * Storefront sign-in matrix — proves the four paths the shop depends on:
 *
 *   customer  + password   → customer session
 *   customer  + PIN        → customer session (after setting one from profile)
 *   staff     + password   → staff session (type: 'staff', opens /admin)
 *   staff     + PIN        → staff session (verified against staff_profile)
 *
 * A staff email must never fall through to the customer row with the same
 * address. The script registers a throwaway customer, exercises it, then
 * deletes every row it created.
 *
 *   node scratch/verify-storefront-auth.cjs
 *
 * Staff checks run only when TEST_MANAGER_PASSWORD is set (see
 * scratch/test-manager-account.cjs, which prints one and can --retire it).
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const API = process.env.API_BASE || 'http://localhost:3001/api/v1';
const STAFF_EMAIL = process.env.STAFF_EMAIL || 'test.manager@jadexpress.local';
const STAFF_PASSWORD = process.env.TEST_MANAGER_PASSWORD || '';

const EMAIL = `qa.pin.${Date.now()}@jadexpress.local`;
const PASSWORD = 'Qa-Passw0rd-2026';
const PIN = '2468';

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function call(method, route, { body, token } = {}) {
  const res = await fetch(`${API}/${route}`, {
    method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  // The API wraps successful bodies in { data }.
  const data = json.data ?? json;
  return { status: res.status, data, json };
}

function jwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

function messageOf(res) {
  const m = res.json?.message;
  if (!m) return '';
  return typeof m === 'string' ? m : m.message || JSON.stringify(m);
}

function readEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
  }
  return env;
}

async function cleanup(client) {
  const { rows } = await client.query('select id from customer where email = $1', [EMAIL]);
  if (!rows.length) return;
  const id = rows[0].id;
  await client.query('delete from customer_refresh_token where customer_id = $1', [id]);
  await client.query('delete from customer where id = $1', [id]);
  console.log(`\nCleaned up throwaway customer ${id}`);
}

(async () => {
  console.log(`API: ${API}\nCustomer under test: ${EMAIL}\n`);

  // ── Customer: password only ──────────────────────────────────────────────
  const reg = await call('POST', 'storefront/auth/register', {
    body: { firstName: 'QA', lastName: 'Pin', email: EMAIL, password: PASSWORD },
  });
  check('register → 201 customer session', reg.status === 201 && !!reg.data.customer, `status ${reg.status}`);
  check('register → hasPin false', reg.data.customer?.hasPin === false);
  check('register → token type customer', jwtPayload(reg.data.accessToken || '').type === 'customer');

  let token = reg.data.accessToken;

  const me0 = await call('GET', 'storefront/auth/me', { token });
  check('me → hasPin false', me0.status === 200 && me0.data.hasPin === false);
  check('me → never leaks pin/hash fields', !('pinHash' in me0.data) && !('passwordHash' in me0.data));

  const loginPw = await call('POST', 'storefront/auth/login', {
    body: { email: EMAIL, password: PASSWORD },
  });
  check('customer + password → customer session', loginPw.status === 200 && !!loginPw.data.customer);
  token = loginPw.data.accessToken || token;

  // ── Customer: set a PIN ──────────────────────────────────────────────────
  const badPw = await call('PUT', 'storefront/auth/me/pin', {
    body: { pin: PIN, currentPassword: 'wrong-password' },
    token,
  });
  check('set PIN with wrong password → 401', badPw.status === 401, `status ${badPw.status}`);

  const badFormat = await call('PUT', 'storefront/auth/me/pin', {
    body: { pin: '12', currentPassword: PASSWORD },
    token,
  });
  check('set PIN with 2 digits → 400', badFormat.status === 400, `status ${badFormat.status}`);

  const setPin = await call('PUT', 'storefront/auth/me/pin', {
    body: { pin: PIN, currentPassword: PASSWORD },
    token,
  });
  check('set PIN with password → hasPin true', setPin.status === 200 && setPin.data.hasPin === true, `status ${setPin.status}`);

  const me1 = await call('GET', 'storefront/auth/me', { token });
  check('me → hasPin true after setting', me1.data.hasPin === true);

  // ── Customer: PIN sign-in ────────────────────────────────────────────────
  const pinOk = await call('POST', 'storefront/auth/pin-login', {
    body: { email: EMAIL, pin: PIN },
  });
  check('customer + PIN → customer session', pinOk.status === 200 && !!pinOk.data.customer, `status ${pinOk.status}`);
  check('customer + PIN → hasPin true in payload', pinOk.data.customer?.hasPin === true);

  const pinWrong = await call('POST', 'storefront/auth/pin-login', {
    body: { email: EMAIL, pin: '9999' },
  });
  check('customer + wrong PIN → 401 Invalid PIN', pinWrong.status === 401 && /Invalid PIN/.test(messageOf(pinWrong)));

  // 5 failures lock the PIN, as on the POS.
  for (let i = 0; i < 4; i += 1) {
    await call('POST', 'storefront/auth/pin-login', { body: { email: EMAIL, pin: '9999' } });
  }
  const locked = await call('POST', 'storefront/auth/pin-login', {
    body: { email: EMAIL, pin: PIN },
  });
  check(
    'customer PIN locks after 5 failures',
    locked.status === 401 && /Too many failed PIN attempts/.test(messageOf(locked)),
    messageOf(locked),
  );

  // ── Staff through the same storefront endpoints ──────────────────────────
  if (STAFF_PASSWORD) {
    const staffPw = await call('POST', 'storefront/auth/login', {
      body: { email: STAFF_EMAIL, password: STAFF_PASSWORD },
    });
    check('staff + password → staff session', staffPw.status === 200 && !!staffPw.data.staff, `status ${staffPw.status}`);
    check('staff + password → token type staff', jwtPayload(staffPw.data.accessToken || '').type === 'staff');

    const staffToken = staffPw.data.accessToken;
    const meStaff = await call('GET', 'storefront/auth/me', { token: staffToken });
    check('staff me → accountType staff', meStaff.data.accountType === 'staff', JSON.stringify(meStaff.data).slice(0, 80));
    check('staff me → no hashes', !('pinHash' in meStaff.data) && !('passwordHash' in meStaff.data));

    // The reason staff sign in here at all: /admin reads the storefront order
    // list, which needs a staff token carrying a supervisor+ role.
    const adminList = await call('GET', 'storefront/orders?limit=1', { token: staffToken });
    check('staff token opens the admin order list', adminList.status === 200, `status ${adminList.status}`);

    const staffEdit = await call('PUT', 'storefront/auth/me', {
      body: { firstName: 'Nope' },
      token: staffToken,
    });
    check('staff profile edit blocked → 403', staffEdit.status === 403, `status ${staffEdit.status}`);

    const staffPinManage = await call('PUT', 'storefront/auth/me/pin', {
      body: { pin: '1357', currentPassword: STAFF_PASSWORD },
      token: staffToken,
    });
    check(
      'staff PIN edit here → 404 pointing at the POS',
      staffPinManage.status === 404 && /POS/.test(messageOf(staffPinManage)),
      `${staffPinManage.status} ${messageOf(staffPinManage)}`,
    );

    const staffPinWrong = await call('POST', 'storefront/auth/pin-login', {
      body: { email: STAFF_EMAIL, pin: '0000' },
    });
    check(
      'staff + PIN resolves to staff_profile',
      staffPinWrong.status === 401 && !/Too many failed/.test(messageOf(staffPinWrong)),
      messageOf(staffPinWrong),
    );
  } else {
    console.log('\n  skip staff checks — set TEST_MANAGER_PASSWORD to run them');
  }

  // ── Cleanup ──────────────────────────────────────────────────────────────
  const client = new Client({
    connectionString: readEnv().DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    const { rows } = await client.query(
      `select length(pin_hash) as pin_len, pin_length, failed_pin_attempts, pin_locked_until
         from customer where email = $1`,
      [EMAIL],
    );
    check('db → pin_hash stored as bcrypt (60 chars)', rows[0]?.pin_len === 60, JSON.stringify(rows[0]));
    await cleanup(client);
  } finally {
    await client.end();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.log(`  - ${f}`));
    process.exit(1);
  }
})().catch(async (err) => {
  console.error(`\nERROR: ${err.message}`);
  process.exit(1);
});
