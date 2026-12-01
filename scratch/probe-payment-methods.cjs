/* Probe the outlet's configured payment methods.
 * The create-order response carries `paymentMethods` — the authoritative list
 * of what the paypage can display. GHS 1.00, never paid, sandbox only.
 *
 *   node scratch/probe-payment-methods.cjs
 */
const fs = require('fs');
const path = require('path');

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

  const res = await fetch(`${base}/transactions/outlets/${outlet}/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/vnd.ni-payment.v2+json',
      Accept: 'application/vnd.ni-payment.v2+json',
    },
    body: JSON.stringify({
      action: 'SALE',
      amount: { currencyCode: 'GHS', value: 100 },
      emailAddress: 'probe@jadexpressgh.com',
      merchantAttributes: { redirectUrl: 'https://pos.jadexpressgh.com' },
    }),
  });
  const json = await res.json().catch(() => null);
  console.log('http', res.status);
  console.log(
    JSON.stringify(
      {
        reference: json?.reference,
        status: json?.status,
        paymentMethods: json?.paymentMethods,
        embeddedRel: Object.keys(json?._embedded?.payment?.[0]?._links ?? {}),
      },
      null,
      2,
    ),
  );

  // Close the probe order: an unpaid link stays payable until it expires.
  if (json?.reference) {
    const cancel = await fetch(`${base}/transactions/outlets/${outlet}/orders/${json.reference}/cancel`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/vnd.ni-payment.v2+json',
        Accept: 'application/vnd.ni-payment.v2+json',
      },
    });
    console.log(`cancelled probe order: HTTP ${cancel.status}`);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
