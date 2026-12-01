/* Cancel an unpaid N-Genius sandbox order by reference.
 *
 * Probe scripts create GHS 1.00 SALE orders and never pay them; an open link
 * stays payable until the gateway expires it, so close it explicitly.
 *
 *   node scratch/cancel-probe-order.cjs <order-reference>
 */
const fs = require('fs');
const path = require('path');

const ref = process.argv[2];
if (!ref) {
  console.error('usage: node scratch/cancel-probe-order.cjs <order-reference>');
  process.exit(1);
}

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}

(async () => {
  const base = env.NGENIUS_BASE_URL;
  const outlet = env.NGENIUS_OUTLET_REFERENCE;

  const tokenRes = await fetch(`${base}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  });
  const token = (await tokenRes.json()).access_token;
  if (!token) throw new Error(`auth failed: ${tokenRes.status}`);

  const res = await fetch(`${base}/transactions/outlets/${outlet}/orders/${ref}/cancel`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/vnd.ni-payment.v2+json',
      Accept: 'application/vnd.ni-payment.v2+json',
    },
  });
  const text = await res.text();
  console.log(`cancel ${ref}: HTTP ${res.status} ${text.slice(0, 200)}`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
