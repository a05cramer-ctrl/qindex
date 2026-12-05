// The index rules: what counts as a quantum coin, what is filtered out and why, the weights, the
// hourly answer, rate-limit handling and the cache header.

import assert from 'node:assert/strict';
import test from 'node:test';
import { clearIndexCache, composeIndex, hourlyIndex, rejectReason, rowOf, searchLane, weigh } from '../src/basket.js';
import { create as createBasket } from '../src/handlers/basket.js';
import { loadConfig } from '../src/config.js';

const NOW = Date.UTC(2026, 11, 5, 14, 20, 0); // 14:20 UTC
let n = 0;
const id = () => `Mint${String(++n).padStart(4, 'z').replace(/0/g, 'z')}xxxxxxxxxxxxxxxxxxxxxxxxxxxpump`; // base58: no 0
// a Jupiter tokens/v2 search answer item
const tok = (o = {}) => ({
  id: o.id || id(),
  name: o.name || 'Quantum Thing',
  symbol: o.symbol || 'QT',
  icon: 'https://img.test/x.png',
  decimals: 6,
  holderCount: o.holders ?? 2_000,
  liquidity: o.liq ?? 60_000,
  mcap: 500_000,
  usdPrice: 0.0005,
  createdAt: new Date(NOW - (o.ageH ?? 30) * 3_600_000).toISOString(),
  audit: { mintAuthorityDisabled: o.mintOff ?? true, freezeAuthorityDisabled: o.freezeOff ?? true, topHoldersPercentage: o.top ?? 20 },
  stats1h: { priceChange: 1.2 },
  stats24h: {
    priceChange: -4,
    buyVolume: (o.vol ?? 200_000) / 2,
    sellVolume: (o.vol ?? 200_000) / 2,
    buyOrganicVolume: (o.org ?? 20_000) / 2,
    sellOrganicVolume: (o.org ?? 20_000) / 2,
    numTraders: 500,
  },
});

test('only quantum coins count; tokenized stocks never', () => {
  assert.ok(rowOf(tok({ name: 'Super Quantum Inu' }), NOW));
  assert.ok(rowOf(tok({ name: 'Nothing', symbol: 'QRL' }), NOW));
  assert.ok(rowOf(tok({ name: 'Falcon-512', symbol: 'FALCON' }), NOW));
  assert.equal(rowOf(tok({ name: 'So Did Jesus', symbol: 'JESUS' }), NOW), null);
  assert.equal(rowOf(tok({ name: 'QuantumScape xStock', symbol: 'QSx' }), NOW), null);
  assert.equal(rowOf(tok({ name: 'Quantum Computing - Backpack Securities', symbol: 'QUBT' }), NOW), null);
  assert.equal(rowOf(tok({ name: 'Qrlx', symbol: 'QRLX' }), NOW), null, 'QRL only as a whole word');
});

test('filter reasons, in plain words', () => {
  const r = (o) => rejectReason(rowOf(tok(o), NOW));
  assert.equal(r({}), null);
  assert.equal(r({ holders: 120 }), '120 holders (needs 500)');
  assert.equal(r({ liq: 4_000 }), 'liquidity $4,000 (needs $10,000)');
  assert.equal(r({ vol: 26_000_000, org: 0 }), 'bot volume: $26,000,000 traded, $0 of it real');
  assert.equal(r({ vol: 100_000, org: 3_000 }), 'real volume $3,000 (needs $5,000)');
  assert.equal(r({ mintOff: false }), 'mint authority still on');
  assert.equal(r({ freezeOff: false }), 'freeze authority still on');
  assert.equal(r({ top: 57 }), 'top holders own 57% (max 50%)');
  assert.equal(r({ ageH: 0.5 }), '30 minutes old (needs 2 hours)');
});

test('weights: sqrt of organic volume, capped at 25%, sum to 1', () => {
  const w = weigh([{ organic24_usd: 1_000_000 }, ...Array.from({ length: 5 }, () => ({ organic24_usd: 10_000 }))]);
  assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(w[0] <= 0.25 + 1e-9);
  assert.ok(Math.abs(w[1] - w[2]) < 1e-12);
  const three = weigh([{ organic24_usd: 900 }, { organic24_usd: 1 }, { organic24_usd: 1 }]);
  assert.ok(three.every((x) => Math.abs(x - 1 / 3) < 1e-9), 'with 3 coins the cap is 1/3');
  assert.deepEqual(weigh([]), []);
});

test('compose: top 8 by organic volume, one row per mint, $QINDEX excluded, bots listed, next hour', () => {
  const tokens = [];
  for (let i = 0; i < 11; i++) tokens.push(tok({ name: `Quantum ${i}`, org: 100_000 - i * 5_000 }));
  tokens.push({ ...tokens[0] }); // the same mint from another search term
  tokens.push(tok({ name: 'Quantum Cat', symbol: 'QC', vol: 26_000_000, org: 0 }));
  const own = tok({ name: 'Quantum Index', symbol: 'QINDEX', org: 900_000 });
  tokens.push(own);
  const idx = composeIndex(tokens, NOW, { exclude: [own.id, null] });
  assert.equal(idx.members.length, 8);
  assert.equal(idx.members[0].name, 'Quantum 0');
  assert.ok(!idx.members.some((m) => m.symbol === 'QINDEX'), 'never itself');
  assert.equal(idx.filtered[0].symbol, 'QC');
  assert.match(idx.filtered[0].reason, /^bot volume/);
  assert.equal(idx.waiting.length, 3);
  assert.ok(Math.abs(idx.members.reduce((a, m) => a + m.weight, 0) - 1) < 1e-9);
  assert.equal(idx.next_rebalance_at, Date.UTC(2026, 11, 5, 15, 0, 0) / 1000);
  assert.equal(idx.seen, 12);
});

const fakeJup = (tokens, calls = { n: 0, urls: [] }, { first429 = false } = {}) => async (url, init) => {
  calls.n++;
  calls.urls.push({ url, key: init && init.headers && init.headers['x-api-key'] });
  assert.match(url, /^https:\/\/(lite-)?api\.jup\.ag\/tokens\/v2\/search\?query=/);
  if (first429 && calls.n === 1) return { ok: false, status: 429, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => tokens };
};
const noSleep = async () => {};

test('search: one term at a time, a 429 is retried once, the API key switches host', async () => {
  const calls = { n: 0, urls: [] };
  const r = await searchLane({ fetchImpl: fakeJup([tok()], calls, { first429: true }), sleep: noSleep });
  assert.equal(r.searched, r.terms);
  assert.equal(calls.n, r.terms + 1, 'the 429 was asked again');
  const keyed = { n: 0, urls: [] };
  await searchLane({ apiKey: 'k1', fetchImpl: fakeJup([], keyed), sleep: noSleep, terms: ['quantum'] });
  assert.match(keyed.urls[0].url, /^https:\/\/api\.jup\.ag\//);
  assert.equal(keyed.urls[0].key, 'k1');
});

test('one answer per hour: the second call in the same hour does not search again', async () => {
  clearIndexCache();
  const calls = { n: 0, urls: [] };
  const tokens = [tok({ name: 'Quantum A' }), tok({ name: 'Quantum B' })];
  const a = await hourlyIndex({ fetchImpl: fakeJup(tokens, calls), now: NOW, sleep: noSleep });
  const first = calls.n;
  const b = await hourlyIndex({ fetchImpl: fakeJup(tokens, calls), now: NOW + 60_000, sleep: noSleep });
  assert.equal(calls.n, first);
  assert.equal(a, b);
  await hourlyIndex({ fetchImpl: fakeJup(tokens, calls), now: NOW + 3_600_000, sleep: noSleep });
  assert.ok(calls.n > first, 'a new hour searches again');
  clearIndexCache();
});

const fakeRes = () => ({ headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b; } });

test('handler: cached until the next hour, own mint excluded; 502 when Jupiter is down', async () => {
  clearIndexCache();
  const own = tok({ name: 'Quantum Index', symbol: 'QINDEX', org: 900_000 });
  const cfg = () => loadConfig({ env: { QINDEX_MINT: own.id } });
  const h = createBasket({ cfg, fetchImpl: fakeJup([tok({ name: 'Quantum A' }), own]), now: () => NOW, sleep: noSleep });
  const res = fakeRes();
  await h({ method: 'GET', url: '/api/basket' }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['cache-control'], /s-maxage=2400/); // 14:20 -> 15:00
  const body = JSON.parse(res.body);
  assert.deepEqual(body.members.map((m) => m.name), ['Quantum A']);
  clearIndexCache();
  const down = createBasket({ cfg, fetchImpl: async () => { throw new Error('down'); }, now: () => NOW, sleep: noSleep });
  const r2 = fakeRes();
  await down({ method: 'GET', url: '/api/basket' }, r2);
  assert.equal(r2.statusCode, 502);
  clearIndexCache();
});
