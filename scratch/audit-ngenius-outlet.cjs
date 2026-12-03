/* Read-mostly audit of the Stanbic/N-Genius sandbox outlet, 2026-12-02.
 * Creates two GHS 1.00 orders and cancels both in a finally block.
 *
 *   node scratch/audit-ngenius-outlet.cjs
 */
const fs = require('fs');
const path = require('path');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
const base = env.NGENIUS_BASE_URL;
const outlet = env.NGENIUS_OUTLET_REFERENCE;
const log = (label, value) =>
  console.log(`\n### ${label}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);

(async () => {
  const tokenRes = await fetch(`${base}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  });
  const tokenJson = await tokenRes.json();
  const token = tokenJson.access_token;
  log('token', { http: tokenRes.status, expires_in: tokenJson.expires_in, token_type: tokenJson.token_type });
  if (!token) throw new Error('auth failed');

  const auth = { Authorization: `Bearer ${token}` };
  const pay = {
    ...auth,
    'Content-Type': 'application/vnd.ni-payment.v2+json',
    Accept: 'application/vnd.ni-payment.v2+json',
  };

  const created = [];
  const createOrder = async (label, redirectUrl) => {
    const res = await fetch(`${base}/transactions/outlets/${outlet}/orders`, {
      method: 'POST',
      headers: { ...pay, 'X-NI-Track-Id': env.NGENIUS_TRACK_ID || 'jadexpress-pos' },
      body: JSON.stringify({
        action: 'SALE',
        amount: { currencyCode: 'GHS', value: 100 },
        language: 'en',
        emailAddress: 'audit@jadexpressgh.com',
        merchantOrderReference: label,
        merchantAttributes: {
          redirectUrl,
          cancelUrl: redirectUrl,
          displayName: 'JadeXpress order ' + label,
        },
      }),
    });
    const json = await res.json().catch(() => null);
    if (json?.reference) created.push(json.reference);
    log(`create ${label} (redirect ${redirectUrl})`, {
      http: res.status,
      reference: json?.reference,
      status: json?.status,
      paymentMethods: json?.paymentMethods,
      links: json?._links && Object.keys(json._links),
      paymentHref: json?._links?.payment?.href,
      embedded: json?._embedded && Object.keys(json._embedded),
      errorBody: res.ok ? undefined : json,
    });
    return json;
  };

  try {
    // A. exactly the shape the storefront sends
    const a = await createOrder('JX-AUDIT-A', 'https://jadexpressgh.com/checkout/success/JX-AUDIT-A?gw=ngenius');

    if (a?.reference) {
      // P6: is /transactions/.../orders/{ref} mounted on the Stanbic host?
      const txRes = await fetch(`${base}/transactions/outlets/${outlet}/orders/${a.reference}`, { headers: pay });
      const txJson = await txRes.json().catch(() => null);
      log('GET /transactions/outlets/{o}/orders/{ref}  (P6)', {
        http: txRes.status,
        keys: txJson && Object.keys(txJson),
        status: txJson?.status,
        state: txJson?.state,
        paymentCount: txJson?.payment?.length,
        contentType: txRes.headers.get('content-type'),
      });

      const rpRes = await fetch(`${base}/reporting/outlets/${outlet}/orders/${a.reference}`, { headers: auth });
      const rpJson = await rpRes.json().catch(() => null);
      log('GET /reporting/outlets/{o}/orders/{ref}', {
        http: rpRes.status,
        status: rpJson?.status,
        cancelled: rpJson?.cancelled,
        paymentCards: rpJson?.paymentCards?.length,
        capturesNRefunds: rpJson?.capturesNRefunds,
        settlements: rpJson?.settlements,
        eventGroups: (rpJson?._embedded?.events || []).map((e) => `${e.eventGroupType}:${e.status}`),
      });

      const rp406 = await fetch(`${base}/reporting/outlets/${outlet}/orders/${a.reference}`, { headers: pay });
      log('GET /reporting with ni-payment Accept header', { http: rp406.status });

      if (a?._links?.payment?.href) {
        const page = await fetch(a._links.payment.href).then((r) => r.text()).catch(() => '');
        log('paypage html probe', {
          bytes: page.length,
          altTenantLogo: /alt="tenant-logo"/.test(page),
          altLogo: /alt="logo"/.test(page),
          tiobDeadUrl: page.includes('tiob.or.tz'),
          advansis: page.includes('Advansis'),
          ourDisplayName: page.includes('JadeXpress order JX-AUDIT-A'),
          jadexpressAnywhere: /jadexpress/i.test(page),
        });
      }
    }

    // B. a foreign redirect URL — is redirect whitelisting enforced? (P7)
    await createOrder('JX-AUDIT-B', 'https://example.com/not-whitelisted');

    const brand = await fetch(`https://paypage.sandbox.stanbicbank.com.gh/api/outlets/${outlet}/branding`, {
      headers: auth,
    });
    log('paypage branding endpoint', { http: brand.status, body: await brand.json().catch(() => null) });

    const cfg = await fetch(`${base}/config/outlets/${outlet}/configs/merchant-brand`, { headers: auth });
    log('config-service merchant-brand', {
      http: cfg.status,
      body: (await cfg.text().catch(() => '')).slice(0, 300),
    });
  } finally {
    for (const ref of created) {
      const res = await fetch(`${base}/transactions/outlets/${outlet}/orders/${ref}/cancel`, { method: 'PUT', headers: pay });
      log(`cancel ${ref}`, { http: res.status, body: await res.text().catch(() => '') });
    }
  }
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
