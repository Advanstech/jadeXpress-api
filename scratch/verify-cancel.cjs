/* Verify PUT .../orders/{ref}/cancel works on Stanbic's sandbox and that the
 * order is really closed afterwards. Creates one GHS 1.00 order, cancels it.
 *
 *   node scratch/verify-cancel.cjs
 */
const fs = require('fs');

const env = {};
for (const l of fs.readFileSync('/Users/nana/SCEnv/AntiGravityIDEnv/JADEXPRESS/api/.env', 'utf8').split('\n')) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}

const base = env.NGENIUS_BASE_URL;
const outlet = env.NGENIUS_OUTLET_REFERENCE;

async function token() {
  const res = await fetch(`${base}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  });
  return (await res.json()).access_token;
}

(async () => {
  const t = await token();

  const created = await fetch(`${base}/transactions/outlets/${outlet}/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${t}`,
      'Content-Type': 'application/vnd.ni-payment.v2+json',
      Accept: 'application/vnd.ni-payment.v2+json',
    },
    body: JSON.stringify({
      action: 'SALE',
      amount: { currencyCode: 'GHS', value: 100 },
      emailAddress: 'probe@jadexpressgh.com',
      merchantOrderReference: 'JX-CANCEL-0001',
      merchantAttributes: { redirectUrl: 'https://pos.jadexpressgh.com' },
    }),
  });
  const order = await created.json();
  console.log('create  http', created.status, 'ref', order?.reference);
  if (!created.ok) return console.log(order);

  const cancelled = await fetch(
    `${base}/transactions/outlets/${outlet}/orders/${order.reference}/cancel`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${(await token())}`,
        'Content-Type': 'application/vnd.ni-payment.v2+json',
        Accept: 'application/vnd.ni-payment.v2+json',
      },
    },
  );
  const cancelBody = await cancelled.json().catch(() => null);
  console.log('cancel  http', cancelled.status, cancelled.ok ? '✅' : '❌');
  if (!cancelled.ok) console.log(cancelBody);

  const after = await (
    await fetch(`${base}/reporting/outlets/${outlet}/orders/${order.reference}`, {
      headers: { Authorization: `Bearer ${await token()}` },
    })
  ).json();
  console.log('after   ', { status: after?.status, cancelled: after?.cancelled });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
