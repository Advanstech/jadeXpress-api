/* Proves a POS collection returns to the till, not the storefront checkout,
 * and that abandoning the pay page comes back with a cancelled flag.
 *
 * Creates one GHS 1.00 card intent, reads its order straight from the bank to
 * see what `merchantAttributes` we actually sent (redirectUrl + cancelUrl),
 * then cancels the intent so nothing is left open.
 *
 *   STAFF_EMAIL=… STAFF_PASSWORD=… node scratch/verify-return-urls.cjs
 */
const fs = require('fs');
const path = require('path');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}

const API = process.env.API_BASE || 'http://localhost:3001/api/v1';
const STAFF_EMAIL = process.env.STAFF_EMAIL;
const STAFF_PASSWORD = process.env.STAFF_PASSWORD;

let pass = 0;
let fail = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
  ok ? pass++ : fail++;
};

async function gatewayToken() {
  const res = await fetch(`${env.NGENIUS_BASE_URL}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  });
  const json = await res.json().catch(() => null);
  if (!json?.access_token) throw new Error(`gateway auth failed (${res.status})`);
  return json.access_token;
}

(async () => {
  if (!STAFF_EMAIL || !STAFF_PASSWORD) throw new Error('STAFF_EMAIL / STAFF_PASSWORD required');

  const loginRes = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: STAFF_EMAIL, password: STAFF_PASSWORD }),
  });
  const login = (await loginRes.json()).data ?? {};
  if (!login.accessToken) throw new Error(`login failed (${loginRes.status})`);
  const staff = {
    Authorization: `Bearer ${login.accessToken}`,
    'Content-Type': 'application/json',
  };

  const created = await fetch(`${API}/payments/intents`, {
    method: 'POST',
    headers: staff,
    body: JSON.stringify({
      channel: 'card',
      amountPesewas: 100,
      label: 'RETURN-URL PROBE',
    }),
  });
  const intent = (await created.json()).data ?? {};
  check('intent created', created.status === 201, `http ${created.status} ref ${intent.gatewayOrderRef ?? '—'}`);
  if (!intent.gatewayOrderRef) throw new Error('no gateway order reference on the intent');

  try {
    const token = await gatewayToken();
    const orderRes = await fetch(
      `${env.NGENIUS_BASE_URL}/transactions/outlets/${env.NGENIUS_OUTLET_REFERENCE}/orders/${intent.gatewayOrderRef}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.ni-payment.v2+json',
        },
      },
    );
    const order = (await orderRes.json().catch(() => null)) ?? {};
    const attrs = order.merchantAttributes ?? {};
    const expectedRedirect = `${env.POS_APP_URL || 'https://pos.jadexpressgh.com'}/pay/complete`;

    console.log(`\n  redirectUrl: ${attrs.redirectUrl}`);
    console.log(`  cancelUrl  : ${attrs.cancelUrl}\n`);

    check('bank accepted the order', orderRes.status === 200, `http ${orderRes.status}`);
    check(
      'redirect returns to the POS, not the storefront',
      attrs.redirectUrl === expectedRedirect,
      attrs.redirectUrl,
    );
    check(
      'cancel target is distinct and flagged',
      attrs.cancelUrl === `${expectedRedirect}?status=cancelled`,
      attrs.cancelUrl,
    );
    check('cancel is not the same URL as success', attrs.cancelUrl !== attrs.redirectUrl);
  } finally {
    const cancelRes = await fetch(`${API}/payments/intents/${intent.id}/cancel`, {
      method: 'POST',
      headers: staff,
      // Fastify rejects an empty body when Content-Type is application/json.
      body: JSON.stringify({}),
    });
    const cancelRaw = await cancelRes.text();
    const cancelled = JSON.parse(cancelRaw).data ?? { error: cancelRaw };
    check(
      'intent cancelled (no money left open)',
      cancelRes.status === 200,
      `http ${cancelRes.status} ${cancelled.status ?? JSON.stringify(cancelled).slice(0, 160)}`,
    );
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  console.error(`\nABORTED: ${err.message}`);
  process.exit(1);
});
