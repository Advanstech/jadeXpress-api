/* Read the outlet's branding config that the hosted pay page renders.
 * Read-only: no orders, no writes. Prints the exact JSON the pay page uses for
 * `<img id="logo">` and `<img alt="tenant-logo">`.
 *
 *   node scratch/inspect-branding.cjs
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
const payPage = 'https://paypage.sandbox.stanbicbank.com.gh';

async function show(label, url, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  try {
    const res = await fetch(url, { headers });
    const body = await res.text();
    console.log(`\n=== ${label} — ${res.status} ${res.headers.get('content-type') ?? ''}`);
    console.log(body.slice(0, 1200) || '(empty)');
  } catch (err) {
    console.log(`\n=== ${label} — FAILED ${err.message}`);
  }
}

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
  const token = (await tokenRes.json()).access_token;
  if (!token) throw new Error(`auth failed: ${tokenRes.status}`);

  await show('gateway /config/outlets/:id/configs/merchant-brand', `${base}/config/outlets/${outlet}/configs/merchant-brand`, token);
  await show('gateway /config/outlets/:id/configs/tenant-brand', `${base}/config/outlets/${outlet}/configs/tenant-brand`, token);
  await show('paypage /api/outlets/:id/branding', `${payPage}/api/outlets/${outlet}/branding`, token);
  await show('paypage /config/outlets/:id/configs/merchant-brand', `${payPage}/config/outlets/${outlet}/configs/merchant-brand`, token);
})();
