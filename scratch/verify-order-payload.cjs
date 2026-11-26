/* Verify the enriched create-order payload is accepted by Stanbic's sandbox.
 * Mirrors exactly what NgeniusService now sends when the customer has a name,
 * address and an order number: language, merchantOrderReference, offerOnly
 * (unset), billingAddress + shippingAddress, emailAddress.
 *
 *   node scratch/verify-order-payload.cjs
 */
const fs = require('fs');

const env = {};
for (const l of fs.readFileSync('/Users/nana/SCEnv/AntiGravityIDEnv/JADEXPRESS/api/.env', 'utf8').split('\n')) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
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

  const block = {
    firstName: 'Hanson',
    lastName: 'Peprah',
    address1: 'North Legon, Old Ashongman',
    city: 'Accra',
    countryCode: 'GH',
  };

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
      language: 'en',
      merchantAttributes: {
        redirectUrl: 'https://pos.jadexpressgh.com',
        cancelUrl: 'https://pos.jadexpressgh.com',
        displayName: 'Payload probe',
      },
      emailAddress: 'probe@jadexpressgh.com',
      merchantOrderReference: 'JX-VERIFY-0001',
      billingAddress: block,
      shippingAddress: block,
    }),
  });

  const json = await res.json().catch(() => null);
  console.log('http', res.status, res.ok ? '✅ accepted' : '❌ rejected');
  console.log(
    JSON.stringify(
      {
        reference: json?.reference,
        merchantOrderReference: json?.merchantOrderReference,
        paymentMethods: json?.paymentMethods,
        error: res.ok ? undefined : json,
      },
      null,
      2,
    ),
  );
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
