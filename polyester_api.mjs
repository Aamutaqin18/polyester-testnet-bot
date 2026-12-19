// Polyester Testnet API helper — Ed25519 signed requests.
// Private key lives in ~/.config/polyester-testnet/api_private_key (600), never printed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = 'https://api.testnet.polyester.com';
const cfg = path.join(os.homedir(), '.config', 'polyester-testnet');
const keyId = fs.readFileSync(path.join(cfg, 'api_key_id'), 'utf8').trim();
const privHex = fs.readFileSync(path.join(cfg, 'api_private_key'), 'utf8').trim();
const privRaw = Buffer.from(privHex, 'hex');
if (privRaw.length !== 32) throw new Error('private key must be 32 bytes');
// Wrap raw Ed25519 seed in PKCS8 DER for Node crypto.
const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), privRaw]);
const privateKey = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });

function canonicalQuery(searchParams) {
  const pairs = [];
  for (const [k, v] of searchParams.entries()) pairs.push([k, v]);
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return pairs.map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');
}

let clockOffsetMs = 0;
async function syncClock() {
  const sent = Date.now();
  const res = await fetch(BASE + '/v1/time');
  const received = Date.now();
  const { serverTimeMs } = await res.json();
  clockOffsetMs = Number(serverTimeMs) - (sent + received) / 2;
}

export async function request(method, pathname, { query = {}, body = null } = {}) {
  const url = new URL(BASE + pathname);
  for (const [k, v] of Object.entries(query)) url.searchParams.append(k, String(v));
  const bodyBytes = body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
  const ts = String(Math.round(Date.now() + clockOffsetMs));
  const canonical = [ts, method.toUpperCase(), pathname, canonicalQuery(url.searchParams),
    crypto.createHash('sha256').update(bodyBytes).digest('hex')].join('\n');
  const sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), privateKey).toString('hex');
  const res = await fetch(url, {
    method,
    headers: {
      'X-API-KEY-ID': keyId,
      'X-API-TIMESTAMP': ts,
      'X-API-SIGNATURE': sig,
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === null ? undefined : bodyBytes,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, ok: res.ok, json, text: json ? undefined : text.slice(0, 500) };
}

const cmd = process.argv[2];
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) await syncClock();
export { syncClock };
if (!isMain) { /* imported as library */ }
else if (cmd === 'status') {
  console.log(JSON.stringify(await request('GET', '/v1/trading/daily-claim'), null, 2));
} else if (cmd === 'balances') {
  const r = await request('GET', '/v1/balances');
  if (r.ok && r.json) {
    const rows = r.json.balances ?? r.json.rows ?? r.json;
    const nonzero = (Array.isArray(rows) ? rows : []).filter((b) =>
      [b.trading, b.available, b.funding].some((x) => x && Number(x) !== 0));
    console.log(JSON.stringify({ status: r.status, nonzero }, null, 2));
  } else console.log(JSON.stringify(r, null, 2));
} else if (cmd === 'claim') {
  if (process.argv[3] !== '--confirm') { console.error('Refusing: pass --confirm to claim'); process.exit(2); }
  console.log(JSON.stringify(await request('POST', '/v1/trading/daily-claim/claim', { body: {} }), null, 2));
} else {
  console.error('Usage: node polyester_api.mjs status|balances|claim --confirm');
  process.exit(2);
}
