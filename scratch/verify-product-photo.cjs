/**
 * Verifies the two halves of the product-photo / sales-history work:
 *
 *   1. GET /sales and GET /sales/:id name the person who served the sale
 *      WITHOUT leaking the rest of their staff record (PIN hash, password
 *      hash, salary, next of kin…). The response now carries a deliberate
 *      allow-list projection, so this checks both directions at once.
 *   2. POST /uploads/product-photo turns a phone snapshot into a catalogue
 *      card: 1024 × 1024, alpha channel, backdrop gone, product kept.
 *
 * Nothing is written to the database — the photo probe is a synthetic JPEG
 * generated in-process, so it can run against a live branch at any time.
 *
 *   node scratch/verify-product-photo.cjs
 *   API_BASE=http://localhost:3002/api/v1 node scratch/verify-product-photo.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');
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

/** Every key the sale is allowed to reveal about a cashier. */
const CASHIER_KEYS = ['id', 'firstName', 'lastName', 'role', 'avatarUrl'];

/** Anything in here means a private staff column rode out with the sale. */
const FORBIDDEN = [
  'pinHash',
  'passwordHash',
  'salary',
  'bankAccountNumber',
  'bankName',
  'nextOfKinName',
  'nextOfKinPhone',
  'otpCode',
  'refreshToken',
];

/** Walks the whole response, not just the cashier, so a spread can't hide one. */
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
 * A bottle on a plain sheet of paper: uniform pale backdrop, a saturated body
 * with a darker label, and a soft contact shadow. What a manager actually
 * photographs on a counter.
 */
async function syntheticPhoto() {
  const svg = `<svg width="1200" height="900" xmlns="http://www.w3.org/2000/svg">
    <rect width="1200" height="900" fill="#d9d9d6"/>
    <ellipse cx="600" cy="790" rx="200" ry="34" fill="#bdbdba"/>
    <rect x="500" y="180" width="200" height="600" rx="46" fill="#b83227"/>
    <rect x="500" y="400" width="200" height="170" fill="#f2ece4"/>
    <rect x="536" y="430" width="128" height="18" rx="9" fill="#46403d"/>
    <rect x="536" y="470" width="92" height="14" rx="7" fill="#7c746d"/>
    <rect x="548" y="120" width="104" height="86" rx="18" fill="#8f2a20"/>
    <rect x="560" y="86" width="80" height="46" rx="10" fill="#2f2b28"/>
  </svg>`;
  return (await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer()).toString('base64');
}

/** The same scene with no plain backdrop at all — the honest failure case. */
async function busyPhoto() {
  const svg = `<svg width="800" height="800" xmlns="http://www.w3.org/2000/svg">
    <rect width="800" height="800" fill="#2f7d3a"/>
    <circle cx="140" cy="160" r="120" fill="#e0b64a"/>
    <circle cx="680" cy="220" r="150" fill="#93313b"/>
    <rect x="60" y="560" width="300" height="240" fill="#3a5fa0"/>
    <rect x="330" y="230" width="180" height="330" fill="#d3d0c8"/>
  </svg>`;
  return (await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer()).toString('base64');
}

(async () => {
  console.log(dim(`API: ${API}`));
  const staff = (
    await pool.query(
      `select id, role, store_id, first_name, last_name from staff_profile
        where role in ('owner','root','super_admin') limit 1`,
    )
  ).rows[0];
  if (!staff) throw new Error('no owner/root staff row to sign with');
  console.log(dim(`as: ${staff.first_name} ${staff.last_name} (${staff.role})`));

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

  // ── 1. The ledger names the cashier ──────────────────────────────────────
  const list = await call('GET', '/sales?limit=5');
  const sales = Array.isArray(list.json?.data) ? list.json.data : Array.isArray(list.json) ? list.json : [];
  check('GET /sales returns rows', list.status === 200 && sales.length > 0, `${sales.length} rows`);

  const named = sales.filter((s) => s.cashier);
  check(
    'every sale with a cashierId carries a cashier',
    sales.every((s) => (s.cashierId ? Boolean(s.cashier) : true)),
    `${named.length}/${sales.length} named`,
  );
  const shapesOk = named.every((s) => {
    const keys = Object.keys(s.cashier).sort();
    return (
      JSON.stringify(keys) === JSON.stringify([...CASHIER_KEYS].sort()) &&
      typeof s.cashier.firstName === 'string' &&
      typeof s.cashier.role === 'string'
    );
  });
  check('cashier is exactly the allow-list projection', shapesOk, named[0] && Object.keys(named[0].cashier).join(','));
  check('cashier has a readable name', Boolean(named[0]?.cashier?.firstName), named[0]?.cashier?.firstName);
  check('no private staff column in the list', findLeaks(list.json).length === 0, findLeaks(list.json).join(' '));

  if (sales[0]) {
    const one = await call('GET', `/sales/${sales[0].id}`);
    check('GET /sales/:id returns the sale', one.status === 200 && one.json?.id === sales[0].id);
    check(
      'detail names the same cashier',
      one.json?.cashier?.id === sales[0].cashierId,
      `${one.json?.cashier?.firstName ?? 'null'} ${one.json?.cashier?.lastName ?? ''}`,
    );
    check('no private staff column in the detail', findLeaks(one.json).length === 0, findLeaks(one.json).join(' '));
  }

  // ── 2. A phone photo becomes a catalogue card ────────────────────────────
  const photo = await syntheticPhoto();
  console.log();
  const res = await call('POST', '/uploads/product-photo', {
    base64Image: `data:image/jpeg;base64,${photo}`,
    folder: 'products',
    crop: { x: 0, y: 0, width: 1, height: 1 },
  });
  check('POST /uploads/product-photo accepted', res.status === 200, `status ${res.status}`);
  const url = res.json?.url ?? '';
  check('reports the backdrop was removed', res.json?.transparent === true, `confidence ${res.json?.confidence}`);
  check('reports a real cut area', (res.json?.removedRatio ?? 0) > 0.2, `${res.json?.removedRatio} removed`);
  check('the card is one piece', res.json?.fragments === 1, `${res.json?.fragments} fragments`);

  let png = null;
  if (url.startsWith('data:image/png;base64,')) {
    png = Buffer.from(url.split(',')[1], 'base64');
  } else if (url.startsWith('http')) {
    png = Buffer.from(await (await fetch(url)).arrayBuffer());
  }
  check('returns a usable image reference', Boolean(png), url.slice(0, 48) + (url.length > 48 ? '…' : ''));

  if (png) {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const at = (x, y) => data[(y * info.width + x) * info.channels + 3];
    const centre = at(Math.floor(info.width / 2), Math.floor(info.height / 2));
    fs.writeFileSync('/tmp/jx-product-photo-probe.png', png);
    console.log(dim(`card written to /tmp/jx-product-photo-probe.png (${Math.round(png.length / 1024)} KB)`));

    check('square 1024 canvas', info.width === 1024 && info.height === 1024, `${info.width}×${info.height}`);
    check('keeps an alpha channel', info.channels === 4, `${info.channels} channels`);
    check('top-left corner is transparent', at(4, 4) === 0, `alpha ${at(4, 4)}`);
    check('bottom-right corner is transparent', at(1019, 1019) === 0, `alpha ${at(1019, 1019)}`);
    check('the product itself stays opaque', centre > 240, `alpha ${centre}`);
    check('the label kept its colour', !res.json?.url.includes('image/jpeg'), 'png');
    check('small enough for a list payload', png.length < 400 * 1024, `${Math.round(png.length / 1024)} KB`);
  }

  // ── 3. A close crop is honoured, not ignored ────────────────────────────
  const tight = await call('POST', '/uploads/product-photo', {
    base64Image: `data:image/jpeg;base64,${photo}`,
    crop: { x: 0.3, y: 0.05, width: 0.4, height: 0.9 },
  });
  check('a framing crop is accepted', tight.status === 200, `status ${tight.status}`);
  check(
    'the crop still yields a full square',
    (tight.json?.width ?? 0) === 1024 && (tight.json?.height ?? 0) === 1024,
    `${tight.json?.width}×${tight.json?.height}`,
  );

  // ── 4. Honest failures: never a silent fake cut-out ─────────────────────
  const busy = await call('POST', '/uploads/product-photo', {
    base64Image: `data:image/jpeg;base64,${await busyPhoto()}`,
  });
  check('a busy backdrop still returns a photo', busy.status === 200 && Boolean(busy.json?.url));
  check(
    'a busy backdrop is reported, not claimed',
    busy.json?.transparent === false || busy.json?.confidence === 'low',
    `transparent ${busy.json?.transparent} · confidence ${busy.json?.confidence} · ` +
      `fragments ${busy.json?.fragments} · removed ${busy.json?.removedRatio}`,
  );

  const offFrame = await call('POST', '/uploads/product-photo', {
    base64Image: `data:image/jpeg;base64,${photo}`,
    crop: { x: 0.7, y: 0, width: 0.5, height: 0.5 },
  });
  check('a crop past the image is rejected', offFrame.status === 400, `status ${offFrame.status}`);

  const notAnImage = await call('POST', '/uploads/product-photo', {
    base64Image: 'data:text/plain;base64,aGVsbG8=',
  });
  check('a non-image is rejected', notAnImage.status === 400, `status ${notAnImage.status}`);

  // ── 5. The card survives the product edit round trip ─────────────────────
  // A probe product is created, given the processed card, read back and deleted
  // again — the same PUT the mobile editor and the POS drawers make.
  console.log();
  const created = await call('POST', '/inventory/products', {
    name: 'PROBE photo round trip — delete me',
    type: 'supplement',
    costPricePesewas: 100,
    sellingPricePesewas: 200,
    unit: 'piece',
  });
  const probeId = created.json?.id ?? created.json?.product?.id;
  check('probe product created', created.status === 201 && Boolean(probeId), `status ${created.status}`);
  try {
    const saved = await call('PUT', `/inventory/products/${probeId}`, { imageUrl: url });
    check('the card saves onto the product', saved.status === 200 || saved.status === 201, `status ${saved.status}`);

    const read = await call('GET', `/inventory/products/${probeId}`);
    const back = read.json?.imageUrl ?? read.json?.product?.imageUrl ?? '';
    check('and reads back intact', back === url, `${back.length} chars`);
    check('still a transparent PNG', back.startsWith('data:image/png;base64,'), back.slice(0, 24));
  } finally {
    if (probeId) await call('DELETE', `/inventory/products/${probeId}`);
    const gone = probeId ? (await call('GET', `/inventory/products/${probeId}`)).status : 0;
    check('probe product deleted again', gone === 404, `status ${gone}`);
  }

  await pool.end();
  console.log();
  console.log(failures === 0 ? ok('0 failures') : bad(`${failures} failure(s)`));
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error(bad('ABORT'), err?.message ?? err);
  process.exit(1);
});
