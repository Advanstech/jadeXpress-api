const fs = require('fs');
const env = {};
for (const l of fs.readFileSync('/Users/nana/SCEnv/AntiGravityIDEnv/JADEXPRESS/api/.env', 'utf8').split('\n')) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].trim();
}
(async () => {
  const base = env.NGENIUS_BASE_URL;
  const outlet = env.NGENIUS_OUTLET_REFERENCE;
  const t = await (await fetch(`${base}/identity/auth/access-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${env.NGENIUS_API_KEY}`,
      'Content-Type': 'application/vnd.ni-identity.v1+json',
      Accept: 'application/vnd.ni-identity.v1+json',
    },
    body: JSON.stringify({ realmName: env.NGENIUS_REALM }),
  })).json();
  const r = await fetch(`${base}/reporting/outlets/${outlet}/orders/${process.argv[2]}`, {
    headers: { Authorization: `Bearer ${t.access_token}` },
  });
  console.log('http', r.status);
  console.log(JSON.stringify(await r.json(), null, 2).slice(0, 5000));
})();
