// Polyester testnet bot: daily claim + genuine momentum spot trading.
// No wash trading / self-matching / artificial volume. Paper assets only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PolyesterClient, POLYESTER_TESTNET_ENVIRONMENT, evmHexToBytes } from '@polyester/sdk';
import { request, syncClock } from './polyester_api.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const statePath = path.join(here, 'state.json');
const logPath = path.join(here, 'trades.jsonl');
const cfg = path.join(os.homedir(), '.config', 'polyester-testnet');
const keyId = fs.readFileSync(path.join(cfg, 'api_key_id'), 'utf8').trim();
const privHex = fs.readFileSync(path.join(cfg, 'api_private_key'), 'utf8').trim();

const client = new PolyesterClient({
  environment: POLYESTER_TESTNET_ENVIRONMENT,
  auth: { kind: 'api-key-ed25519', getKeyId: () => keyId, getSecretKey: () => evmHexToBytes('0x' + privHex), recvWindow: 30000 },
});

const loadState = () => { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return { positions: {}, lastRebalanceDay: null }; } };
const saveState = (s) => { const tmp = statePath + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s, null, 2)); fs.renameSync(tmp, statePath); };
const log = (rec) => fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
const num = (x) => Number(x ?? 0);
const floorStep = (qty, step) => {
  const s = Number(step); if (!s) return qty;
  const units = Math.floor(qty / s + 1e-9);
  const dec = (String(step).split('.')[1] ?? '').length;
  return Number((units * s).toFixed(dec));
};

async function overview() {
  const res = await fetch('https://api.testnet.polyester.com/v1/spot/markets/overview?limit=500');
  const json = await res.json();
  return new Map((json.markets ?? []).map((m) => [m.symbol, m]));
}
async function balances() {
  await syncClock();
  const r = await request('GET', '/v1/balances');
  if (!r.ok) throw new Error('balances ' + r.status + ' ' + (r.json?.code ?? ''));
  const rows = r.json.balances ?? r.json;
  return new Map(rows.map((b) => [b.symbol, b]));
}
const avail = (bals, sym) => num(bals.get(sym)?.available);

async function marketBuy(symbol, symbolId, notionalUsd) {
  const clientOrderId = 'bot-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const r = await client.orders.create({
    symbolId, side: 'buy', maxQuoteDebit: notionalUsd.toFixed(2),
    execution: { type: 'market_ioc' }, clientOrderId,
  });
  log({ kind: 'buy', symbol, notionalUsd, clientOrderId, result: r });
  return r;
}
async function marketSell(symbol, symbolId, qty) {
  const clientOrderId = 'bot-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const r = await client.orders.create({
    symbolId, side: 'sell', qty: String(qty),
    execution: { type: 'market_ioc' }, clientOrderId,
  });
  log({ kind: 'sell', symbol, qty, clientOrderId, result: r });
  return r;
}

async function cycle() {
  const state = loadState();
  const summary = { claim: null, exits: [], entries: [], rebalance: [], errors: [] };

  // 1) Daily claim (idempotent: status first)
  try {
    const st = await client.claims.getDailyClaimStatus();
    summary.claim = { state: st.state, resetAt: st.resetAt };
    if (String(st.state).toLowerCase() === 'available') {
      const c = await client.claims.claimDailyReward();
      summary.claim = { state: c.state, rewards: c.rewards };
      log({ kind: 'claim', result: c });
    }
  } catch (e) { summary.errors.push('claim: ' + (e.code ?? e.message)); }

  await client.catalog.ensureReady();
  const markets = await overview();
  let bals = await balances();

  const priceOf = (sym) => {
    const m = markets.get(sym + '-USDT'); if (!m) return 0;
    const bid = num(m.bestBid), ask = num(m.bestAsk), idx = num(m.indexPrice);
    return bid > 0 && ask > 0 ? (bid + ask) / 2 : idx;
  };
  let equity = avail(bals, 'USDT');
  for (const [sym, b] of bals) if (sym !== 'USDT') equity += num(b.available) * priceOf(sym);
  summary.equityUsdApprox = Math.round(equity * 100) / 100;
  summary.usdtAvailable = avail(bals, 'USDT');

  const constraints = (symbol) => { try { return client.catalog.orders.getSpotOrderConstraints(symbol); } catch { return null; } };
  const tradable = (symbol) => constraints(symbol)?.status === 'enabled';

  // 2) Exits
  for (const [symbol, pos] of Object.entries(state.positions)) {
    const m = markets.get(symbol); if (!m) continue;
    const price = num(m.lastPrice);
    const pnlBps = (price / pos.entryPrice - 1) * 10000;
    const ageH = (Date.now() - pos.entryTs) / 3600000;
    const mom1h = num(m.stats1h?.changeBps);
    const reason = pnlBps >= 150 ? 'take-profit' : pnlBps <= -100 ? 'stop-loss'
      : ageH >= 12 ? 'max-hold' : (ageH >= 2 && mom1h <= -50) ? 'momentum-reversal' : null;
    if (!reason || !tradable(symbol)) continue;
    const base = symbol.split('-')[0];
    const c = constraints(symbol);
    const qty = floorStep(Math.min(pos.qty, avail(bals, base)), c.stepSize);
    if (qty <= 0 || qty * price < num(c.minNotionalQuote)) { delete state.positions[symbol]; continue; }
    try {
      await marketSell(symbol, c.symbolId, qty);
      summary.exits.push({ symbol, qty, price, pnlBps: Math.round(pnlBps), reason });
      delete state.positions[symbol];
      bals = await balances();
    } catch (e) { summary.errors.push(`exit ${symbol}: ${e.code ?? e.message}`); }
  }

  // 3) Rebalance claimed assets into USDT once per UTC day if cash is low
  const today = new Date().toISOString().slice(0, 10);
  if (state.lastRebalanceDay !== today && equity > 0 && avail(bals, 'USDT') < equity * 0.35) {
    for (const base of ['WLD', 'XAUT', 'ETH', 'SOL', 'XRP', 'BNB']) {
      const symbol = base + '-USDT';
      if (state.positions[symbol] || !tradable(symbol)) continue;
      const m = markets.get(symbol); if (!m) continue;
      const c = constraints(symbol);
      const qty = floorStep(avail(bals, base) * 0.6, c.stepSize);
      if (qty <= 0 || qty * num(m.lastPrice) < Math.max(10, num(c.minNotionalQuote))) continue;
      try {
        await marketSell(symbol, c.symbolId, qty);
        summary.rebalance.push({ symbol, qty, notionalUsd: Math.round(qty * num(m.lastPrice) * 100) / 100 });
        bals = await balances();
      } catch (e) { summary.errors.push(`rebalance ${symbol}: ${e.code ?? e.message}`); }
    }
    state.lastRebalanceDay = today;
  }

  // 4) Entries: momentum-ranked, tight spread, liquid, enabled USDT pairs
  const candidates = [...markets.values()]
    .filter((m) => m.symbol.endsWith('-USDT') && !state.positions[m.symbol] && tradable(m.symbol))
    .map((m) => {
      const bid = num(m.bestBid), ask = num(m.bestAsk);
      const spreadBps = bid > 0 ? (ask / bid - 1) * 10000 : 9999;
      return { m, spreadBps, score: num(m.stats1h?.changeBps) + 0.5 * num(m.stats4h?.changeBps) };
    })
    .filter(({ m, spreadBps }) => spreadBps <= 20 && num(m.volume24hUsd) >= 1e6
      && num(m.stats1h?.changeBps) >= 10 && num(m.stats1h?.changeBps) <= 250)
    .sort((a, b) => b.score - a.score);

  const notional = Math.min(150, Math.max(25, equity * 0.15));
  for (const { m } of candidates) {
    if (Object.keys(state.positions).length >= 3) break;
    if (avail(bals, 'USDT') < notional + 5) break;
    const c = constraints(m.symbol);
    const base = m.symbol.split('-')[0];
    const before = avail(bals, base);
    try {
      await marketBuy(m.symbol, c.symbolId, notional);
      await new Promise((r) => setTimeout(r, 2000));
      bals = await balances();
      let got = avail(bals, base) - before;
      if (got <= 0) { await new Promise((r) => setTimeout(r, 3000)); bals = await balances(); got = avail(bals, base) - before; }
      if (got > 0) {
        state.positions[m.symbol] = { qty: got, entryPrice: num(m.lastPrice), entryTs: Date.now() };
        summary.entries.push({ symbol: m.symbol, notionalUsd: Math.round(notional * 100) / 100, qty: got, price: num(m.lastPrice), mom1hBps: num(m.stats1h?.changeBps) });
      } else summary.errors.push(`entry ${m.symbol}: no fill`);
    } catch (e) { summary.errors.push(`entry ${m.symbol}: ${e.code ?? e.message}`); }
  }

  summary.openPositions = state.positions;
  saveState(state);
  log({ kind: 'cycle', summary });
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[2] === 'cycle') await cycle();
else { console.error('Usage: node bot.mjs cycle'); process.exit(2); }
