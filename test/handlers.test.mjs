// The endpoints: the RPC proxy's allowlist, batches and rate limit; /api/fee; /api/crank's GET and
// auth; /api/stats status codes. Plus the real chain and Jupiter clients against fake fetches.

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { SOL_MINT, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/constants.js';
const WINTER_PROGRAM = 'winter5vMwvf51xrSVPTxbAAD6qiSTmPeRTSizMCQCa';
import { create as createRpc } from '../src/handlers/rpc.js';
import { create as createFee } from '../src/handlers/fee.js';
import { create as createCrank } from '../src/handlers/crank.js';
import { create as createStats } from '../src/handlers/stats.js';
import { makeChain } from '../src/chain.js';
import { makeJupiter } from '../src/jupiter.js';
import { makeKeys } from '../src/keys.js';
import { ALLOWED, makeLimiter } from '../src/rpcproxy.js';
import { clearStatsCache } from '../src/stats.js';
import { clearHistoryCache } from '../src/history.js';
import { FakeChain, FakeJupiter, SECRET, SEED, addr, call, fakeClock, fakeUpstream } from './fakes.mjs';

const KEY = 'helius-test-key-0000';
const cfgWith = (env) => () => loadConfig({ env });
const rpcHandler = (opts = {}) => {
  const up = opts.up || fakeUpstream();
  const clock = opts.clock || fakeClock();
  const h = createRpc({ cfg: cfgWith(opts.env || { HELIUS_API_KEY: KEY }), fetchImpl: up.fetchImpl, clock, limiter: opts.limiter || makeLimiter() });
  return { h, up, clock };
};
const req = (body, ip = '1.2.3.4') => ({ method: 'POST', url: '/api/rpc', headers: { 'x-forwarded-for': ip }, body });
const rpcCall = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params });

test('rpc: every allowlisted method passes through to Helius with the key; the key never comes back', async () => {
  const { h, up } = rpcHandler();
  assert.equal(ALLOWED.size, 14);
  assert.ok(!ALLOWED.has('getProgramAccounts'));
  for (const m of ALLOWED) {
    const params = m === 'getProgramAccounts' ? [WINTER_PROGRAM, { encoding: 'base64' }] : m === 'getMultipleAccounts' ? [[addr('x')]] : [];
    const res = await call(h, req(rpcCall(m, params)));
    assert.equal(res.statusCode, 200, m);
    assert.equal(res.json.result.method, m);
    assert.ok(!res.body.includes(KEY));
  }
  assert.ok(up.urls.every((u) => u === `https://mainnet.helius-rpc.com/?api-key=${KEY}`));
});

test('rpc: methods off the list, getProgramAccounts and oversized calls are refused', async () => {
  const { h, up } = rpcHandler();
  for (const m of ['getSignaturesForAddress', 'requestAirdrop', 'getBlock', 'getTransaction', 'minimumLedgerSlot']) {
    const res = await call(h, req(rpcCall(m, [])));
    assert.equal(res.statusCode, 403, m);
    assert.equal(res.json.error.code, -32601);
  }
  let res = await call(h, req(rpcCall('getProgramAccounts', [TOKEN_PROGRAM, {}])));
  assert.equal(res.statusCode, 403, 'getProgramAccounts is closed');
  res = await call(h, req(rpcCall('getMultipleAccounts', [Array.from({ length: 101 }, () => addr('k'))])));
  assert.equal(res.statusCode, 400);
  res = await call(h, req({ id: 1, method: 'getSlot' }));
  assert.equal(res.statusCode, 400, 'jsonrpc 2.0 is required');
  res = await call(h, req('not json'));
  assert.equal(res.statusCode, 400);
  assert.equal(res.json.error.code, -32700);
  res = await call(h, req(JSON.stringify(rpcCall('sendTransaction', ['A'.repeat(70_000)]))));
  assert.equal(res.statusCode, 413);
  res = await call(h, { method: 'GET', url: '/api/rpc', headers: {} });
  assert.equal(res.statusCode, 405);
  assert.equal(up.requests.length, 0, 'nothing refused reached the upstream');
});

test('rpc: batches up to 20; refused calls answer in place, the rest go up in one batch', async () => {
  const { h, up } = rpcHandler();
  const batch = [rpcCall('getSlot', [], 'a'), rpcCall('getBlock', [1], 'b'), rpcCall('getBalance', [addr('w')], 'c')];
  const res = await call(h, req(batch));
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.length, 3);
  assert.equal(res.json[0].result.method, 'getSlot');
  assert.equal(res.json[1].error.code, -32601);
  assert.equal(res.json[1].id, 'b');
  assert.equal(res.json[2].id, 'c');
  assert.equal(res.json[2].result.method, 'getBalance');
  assert.equal(up.requests.length, 1);
  assert.deepEqual(up.requests[0].map((c) => c.method), ['getSlot', 'getBalance']);
  const big = await call(h, req(Array.from({ length: 21 }, (_, i) => rpcCall('getSlot', [], i))));
  assert.equal(big.statusCode, 400);
  const empty = await call(h, req([]));
  assert.equal(empty.statusCode, 400);
  const ok20 = await call(h, req(Array.from({ length: 20 }, (_, i) => rpcCall('getSlot', [], i))));
  assert.equal(ok20.statusCode, 200);
  assert.equal(ok20.json.length, 20);
});

test('rpc: per-IP rate limit counts every call in a batch, resets after the window', async () => {
  const { h, clock } = rpcHandler({ limiter: makeLimiter({ max: 25, windowMs: 60_000 }) });
  const r1 = await call(h, req(Array.from({ length: 20 }, (_, i) => rpcCall('getSlot', [], i)), '9.9.9.9'));
  assert.equal(r1.statusCode, 200);
  const r2 = await call(h, req(Array.from({ length: 6 }, (_, i) => rpcCall('getSlot', [], i)), '9.9.9.9'));
  assert.equal(r2.statusCode, 429);
  assert.ok(Number(r2.headers['retry-after']) > 0);
  const other = await call(h, req(rpcCall('getSlot', []), '8.8.8.8'));
  assert.equal(other.statusCode, 200, 'another IP is not affected');
  clock.tick(60_001);
  const r3 = await call(h, req(rpcCall('getSlot', []), '9.9.9.9'));
  assert.equal(r3.statusCode, 200);
});

test('rpc: RPC_URL is the fallback; nothing configured is 503; upstream down is 502 without the URL', async () => {
  const a = rpcHandler({ env: { RPC_URL: 'https://rpc.example.test/x' } });
  await call(a.h, req(rpcCall('getSlot', [])));
  assert.equal(a.up.urls[0], 'https://rpc.example.test/x');
  const b = rpcHandler({ env: {} });
  assert.equal((await call(b.h, req(rpcCall('getSlot', [])))).statusCode, 503);
  const c = rpcHandler({ up: fakeUpstream({ down: true }) });
  const res = await call(c.h, req(rpcCall('getSlot', [])));
  assert.equal(res.statusCode, 502);
  assert.ok(!res.body.includes(KEY) && !res.body.includes('helius'));
});

test('fee: the fee wallet, 50 bps, the free threshold and the mint; 503 without MASTER_SEED', async () => {
  const mint = addr('mint');
  const h = createFee({ cfg: cfgWith({ MASTER_SEED: SEED, QINDEX_MINT: mint }) });
  const res = await call(h, { method: 'GET', url: '/api/fee' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json, {
    ok: true,
    fee_wallet: makeKeys(SEED).fees().publicKey.toBase58(),
    fee_bps: 50,
    free_threshold_ui: 1_000_000,
    qindex_mint: mint,
  });
  const none = await call(createFee({ cfg: cfgWith({}) }), { method: 'GET', url: '/api/fee' });
  assert.equal(none.statusCode, 503);
  const noMint = await call(createFee({ cfg: cfgWith({ MASTER_SEED: SEED, QINDEX_MINT: 'not a mint' }) }), { method: 'GET', url: '/api/fee' });
  assert.equal(noMint.json.qindex_mint, null);
});

test('crank: GET shows the fee wallet and nothing secret; POST needs the bearer secret', async () => {
  const clock = fakeClock();
  const chain = new FakeChain({ clock });
  const env = { MASTER_SEED: SEED, CRON_SECRET: SECRET };
  const h = createCrank({ cfg: cfgWith(env), chain: () => chain, jup: () => new FakeJupiter(chain), clock });
  const g = await call(h, { method: 'GET', url: '/api/crank' });
  assert.equal(g.statusCode, 200);
  assert.deepEqual(Object.keys(g.json).sort(), ['fee_wallet', 'ok', 'qindex_mint', 'reserve_sol']);
  assert.equal(g.json.fee_wallet, makeKeys(SEED).fees().publicKey.toBase58());
  assert.ok(!g.body.includes(SEED) && !g.body.includes(SECRET));
  assert.equal((await call(h, { method: 'POST', url: '/api/crank' })).statusCode, 401);
  assert.equal((await call(h, { method: 'POST', url: '/api/crank', headers: { authorization: 'Bearer wrong' } })).statusCode, 401);
  const p = await call(h, { method: 'POST', url: '/api/crank', headers: { authorization: `Bearer ${SECRET}` } });
  assert.equal(p.statusCode, 200);
  assert.equal(p.json.ok, true);
  assert.ok(p.json.notes.some((n) => /needs at least/.test(n)));
  const noSecret = createCrank({ cfg: cfgWith({ MASTER_SEED: SEED }), chain: () => chain, clock });
  assert.equal((await call(noSecret, { method: 'POST', url: '/api/crank', headers: { authorization: 'Bearer ' } })).statusCode, 401);
});

test('stats handler: 200 with cache headers; 502 when nothing could be read', async () => {
  clearStatsCache();
  clearHistoryCache();
  const clock = fakeClock();
  const chain = new FakeChain({ clock });
  const h = createStats({ cfg: cfgWith({ MASTER_SEED: SEED }), chain: () => chain, jup: () => new FakeJupiter(chain), clock });
  const ok = await call(h, { method: 'GET', url: '/api/stats' });
  assert.equal(ok.statusCode, 200);
  assert.match(ok.headers['cache-control'], /s-maxage=60/);
  clearStatsCache();
  chain.failing.add('getSignaturesForAddress');
  const down = createStats({ cfg: cfgWith({ MASTER_SEED: SEED }), chain: () => chain, jup: () => ({ prices: async () => { throw new Error('down'); } }), clock });
  const bad = await call(down, { method: 'GET', url: '/api/stats' });
  assert.equal(bad.statusCode, 502);
  assert.equal(bad.json.ok, false);
  clearStatsCache();
});

// ---- the real clients, fed by fake fetches ----------------------------------------------------

test('chain client: batches token accounts of many owners over both token programs', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const json = body.map((c) => ({
      jsonrpc: '2.0',
      id: c.id,
      result: {
        value:
          c.params[1].programId === TOKEN_PROGRAM
            ? [{ pubkey: `ta-${c.params[0]}`, account: { owner: TOKEN_PROGRAM, lamports: 2039280, data: { parsed: { info: { mint: 'M', owner: c.params[0], state: 'initialized', tokenAmount: { amount: '42', decimals: 6 } } } } } }]
            : [{ pubkey: `tb-${c.params[0]}`, account: { owner: TOKEN_2022_PROGRAM, lamports: 2074080, data: { parsed: { info: { mint: 'N', owner: c.params[0], state: 'initialized', tokenAmount: { amount: '0', decimals: 9 }, extensions: [{ extension: 'transferFeeAmount', state: { withheldAmount: 5 } }] } } } } }],
      },
    })).reverse(); // answers may come in any order
    return { status: 200, json: async () => json };
  };
  const chain = makeChain({ rpcUrl: 'https://rpc.test', fetchImpl });
  const owners = Array.from({ length: 30 }, (_, i) => `o${i}`);
  const map = await chain.tokenAccountsOf(owners, 25);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].length, 50);
  assert.equal(map.get('o7').length, 2);
  assert.deepEqual(map.get('o7')[0], { address: 'ta-o7', mint: 'M', owner: 'o7', program: TOKEN_PROGRAM, amount: 42n, decimals: 6, lamports: 2039280n, closable: true });
  assert.equal(map.get('o7')[1].closable, false, 'withheld transfer fees: cannot close');
});

test('chain client: a batch item error throws; programAccounts asks for 65-byte accounts without data', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen = body;
    if (Array.isArray(body)) return { status: 200, json: async () => body.map((c) => ({ jsonrpc: '2.0', id: c.id, error: { code: -32005, message: 'busy' } })) };
    return { status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result: [{ pubkey: 'P', account: { lamports: 1343280 } }] }) };
  };
  const chain = makeChain({ rpcUrl: 'https://rpc.test', fetchImpl });
  await assert.rejects(chain.tokenAccountsOf(['o'], 25), /busy/);
  const list = await chain.programAccounts(WINTER_PROGRAM, 65);
  assert.deepEqual(list, [{ pubkey: 'P', lamports: 1343280n }]);
  assert.equal(seen.params[0], WINTER_PROGRAM);
  assert.deepEqual(seen.params[1].filters, [{ dataSize: 65 }]);
  assert.deepEqual(seen.params[1].dataSlice, { offset: 0, length: 0 });
});

test('jupiter client: price v3 (keyless, 50 ids per call), quote checks', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('/price/v3')) {
      const ids = new URL(url).searchParams.get('ids').split(',');
      const json = Object.fromEntries(ids.filter((i) => i !== 'unknown').map((i) => [i, { usdPrice: i === SOL_MINT ? 150.5 : 0.01 }]));
      return { ok: true, status: 200, json: async () => json };
    }
    if (url.includes('/swap/v1/quote')) return { ok: true, status: 200, json: async () => ({ inputMint: 'A', outputMint: 'B', inAmount: '100', outAmount: '7' }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  const jup = makeJupiter({ fetchImpl });
  const mints = [SOL_MINT, 'unknown', ...Array.from({ length: 60 }, (_, i) => `m${i}`)];
  const p = await jup.prices(mints);
  assert.equal(urls.length, 2);
  assert.ok(urls[0].startsWith('https://lite-api.jup.ag/price/v3?ids='));
  assert.equal(p.get(SOL_MINT), 150.5);
  assert.equal(p.has('unknown'), false);
  assert.equal(p.size, 61);
  assert.ok(await jup.quote({ inputMint: 'A', outputMint: 'B', amount: 100n }));
  assert.equal(await jup.quote({ inputMint: 'A', outputMint: 'C', amount: 100n }), null, 'wrong output mint');
  assert.equal(await jup.quote({ inputMint: 'A', outputMint: 'B', amount: 99n }), null, 'wrong amount');
});

test('config: HELIUS_API_KEY first, RPC_URL second; QINDEX_MINT must look like an address', () => {
  assert.equal(loadConfig({ env: { HELIUS_API_KEY: 'k', RPC_URL: 'https://x.test' } }).rpcUrl, 'https://mainnet.helius-rpc.com/?api-key=k');
  assert.equal(loadConfig({ env: { RPC_URL: 'https://x.test' } }).rpcUrl, 'https://x.test');
  assert.equal(loadConfig({ env: {} }).rpcConfigured, false);
  assert.equal(loadConfig({ env: { QINDEX_MINT: 'nope' } }).mint, null);
  assert.equal(makeKeys('abcd'), null, 'a short seed is refused');
  assert.equal(makeKeys(SEED).fees().publicKey.toBase58(), makeKeys(SEED.toUpperCase()).fees().publicKey.toBase58());
});
