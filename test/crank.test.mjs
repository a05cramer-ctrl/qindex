// The crank against the ledger fake: sells, buys, burns, closes, and does nothing the second time.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair } from '@solana/web3.js';
import { loadConfig } from '../src/config.js';
import { FEE_RESERVE_LAMPORTS, SOL_MINT, TOKEN_2022_PROGRAM } from '../src/constants.js';
import { runCrank } from '../src/crank.js';
import { makeKeys } from '../src/keys.js';
import { signSwapTx } from '../src/tx.js';
import { computeStats } from '../src/stats.js';
import { clearHistoryCache } from '../src/history.js';
import { ATA_RENT, FakeChain, FakeJupiter, SEED, addr, fakeClock } from './fakes.mjs';

const BUNKER = addr('bunker-mint');
const WIF = addr('wif');
const DUST = addr('dust');
const NOPRICE = addr('noprice');
const EMPTY = addr('empty');

function setup({ mint = BUNKER } = {}) {
  const clock = fakeClock();
  const chain = new FakeChain({ clock });
  const jup = new FakeJupiter(chain);
  const keys = makeKeys(SEED);
  const fee = keys.fees().publicKey.toBase58();
  chain.watch = fee;
  chain.addMint(BUNKER, { decimals: 6 });
  chain.addMint(WIF, { decimals: 6 });
  chain.addMint(DUST, { decimals: 9 });
  chain.addMint(NOPRICE, { decimals: 6, program: TOKEN_2022_PROGRAM });
  chain.addMint(EMPTY, { decimals: 6 });
  chain.addMint(SOL_MINT, { decimals: 9 });
  jup.usd.set(BUNKER, 0.0001);
  jup.usd.set(WIF, 2); // 10 WIF = $20
  jup.usd.set(DUST, 0.5); // 1 DUST = $0.50
  const env = { MASTER_SEED: SEED, CRON_SECRET: 'x'.repeat(20) };
  if (mint) env.QINDEX_MINT = mint;
  const cfg = loadConfig({ env });
  return { clock, chain, jup, keys, fee, cfg, run: () => runCrank({ cfg, keys, chain, jup, clock }) };
}

test('without QINDEX_MINT: token fees over $1 are sold, dust stays, empties close, no buy, says so', async () => {
  const s = setup({ mint: null });
  s.chain.recordDeposit(addr('alice'), 50_000_000n); // 0.05 SOL fee
  s.chain.giveTokens(WIF, s.fee, 10_000_000n); // 10 WIF = $20
  s.chain.giveTokens(DUST, s.fee, 1_000_000_000n); // $0.50
  s.chain.giveTokens(EMPTY, s.fee, 0n);
  const r = await s.run();
  assert.equal(r.ok, true);
  assert.equal(r.fee_wallet, s.fee);
  assert.equal(r.sold.length, 1);
  assert.equal(r.sold[0].mint, WIF);
  assert.equal(r.sold[0].status, 'confirmed');
  assert.ok(r.skipped.some((x) => x.mint === DUST && /\$1/.test(x.reason)));
  assert.equal(r.buy, null);
  assert.deepEqual(r.burn, []);
  assert.ok(r.notes.some((n) => /QINDEX_MINT is not set/.test(n)));
  // WIF account (now empty) and EMPTY closed, rent back
  assert.equal(r.closed.length, 1);
  assert.equal(r.closed[0].accounts.length, 2);
  assert.equal(r.closed[0].status, 'confirmed');
  assert.equal(s.chain.tokensOf(DUST, s.fee), 1_000_000_000n);
  // 0.05 SOL + $20 of SOL (0.1) + 2 rents - fees
  const bal = s.chain.balance(s.fee);
  assert.ok(bal > 150_000_000n + 2n * ATA_RENT - 100_000n && bal <= 150_000_000n + 2n * ATA_RENT, String(bal));
});

test('with QINDEX_MINT: sell, buy above the reserve, burn everything bought; the second run does nothing', async () => {
  const s = setup();
  s.chain.recordDeposit(addr('alice'), 1_000_000_000n); // 1 SOL fee
  s.chain.giveTokens(WIF, s.fee, 10_000_000n);
  const supply0 = s.chain.mints.get(BUNKER).supply;
  const r = await s.run();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.sold[0].status, 'confirmed');
  assert.equal(r.buy.status, 'confirmed');
  assert.equal(r.burn.length, 1);
  assert.equal(r.burn[0].status, 'confirmed');
  const burned = BigInt(r.burn[0].amount);
  assert.ok(burned > 0n);
  assert.equal(s.chain.mints.get(BUNKER).supply, supply0 - burned, 'supply went down by exactly the burn');
  assert.equal(s.chain.tokensOf(BUNKER, s.fee), 0n);
  // what is left is the reserve minus the fees of the burn/close transactions and the BUNKER account rent
  const left = s.chain.balance(s.fee);
  assert.ok(left <= FEE_RESERVE_LAMPORTS + ATA_RENT && left > FEE_RESERVE_LAMPORTS - ATA_RENT - 100_000n, String(left));
  assert.equal(new Set(r.signatures).size, r.signatures.length);
  assert.ok(r.signatures.length >= 3);

  const sent = s.chain.sent.length;
  const again = await s.run();
  assert.equal(again.ok, true);
  assert.deepEqual([again.sold, again.burn, again.closed, again.signatures], [[], [], [], []]);
  assert.equal(again.buy.sig, null);
  assert.match(again.buy.note, /reserve/);
  assert.equal(s.chain.sent.length, sent, 'the rerun sent nothing');

  // the stats read the same story back from the fee wallet's history
  clearHistoryCache();
  const st = await computeStats({ cfg: s.cfg, keys: s.keys, chain: s.chain, jup: s.jup, clock: s.clock });
  assert.equal(st.qindex_burned_raw, burned.toString());
  assert.equal(st.qindex_burned, Number(burned) / 1e6);
  assert.equal(st.fee_payments, 1);
  // fees = the 1 SOL deposit + the SOL that selling WIF brought in ($20 / $200 = 0.1 SOL)
  assert.equal(st.fees_collected_sol, 1.1);
});

test('a buy that has not landed is burned by the next run, without buying twice', async () => {
  const s = setup();
  s.chain.recordDeposit(addr('bob'), 500_000_000n);
  s.chain.onSend = (info) => (info.instructions.some((ix) => ix.keys[2] === BUNKER) ? 'drop' : undefined);
  const r1 = await s.run();
  assert.equal(r1.buy.status, 'pending');
  assert.deepEqual(r1.burn, []);
  assert.ok(r1.notes.some((n) => /next run burns/.test(n)));
  s.chain.onSend = null;
  s.chain.landHeld();
  const held = s.chain.tokensOf(BUNKER, s.fee);
  assert.ok(held > 0n);
  const quotes = s.jup.quotes;
  const r2 = await s.run();
  assert.equal(r2.burn.length, 1);
  assert.equal(r2.burn[0].amount, held.toString());
  assert.equal(r2.buy.sig, null, 'nothing above the reserve: no second buy');
  assert.equal(s.jup.quotes, quotes, 'not even a quote');
  assert.equal(s.chain.tokensOf(BUNKER, s.fee), 0n);
});

test('$QINDEX paid as a fee is burned directly, never sold', async () => {
  const s = setup();
  s.chain.fund(s.fee, 5_000_000n); // under the reserve: no buy
  s.chain.giveTokens(BUNKER, s.fee, 123_456_789n);
  const r = await s.run();
  assert.deepEqual(r.sold, []);
  assert.equal(r.burn[0].amount, '123456789');
  assert.equal(r.burn[0].status, 'confirmed');
  assert.equal(s.chain.tokensOf(BUNKER, s.fee), 0n);
});

test('unpriced tokens with no route are skipped with a reason; wrapped SOL is unwrapped; withheld Token-2022 is left', async () => {
  const s = setup({ mint: null });
  s.chain.fund(s.fee, 20_000_000n);
  s.chain.giveTokens(NOPRICE, s.fee, 5_000_000n);
  s.chain.giveTokens(SOL_MINT, s.fee, 30_000_000n);
  const stuck = s.chain.giveTokens(EMPTY, s.fee, 0n, { withheld: 7n });
  const r = await s.run();
  assert.ok(r.skipped.some((x) => x.mint === NOPRICE && /no Jupiter route/.test(x.reason)));
  assert.equal(r.closed.length, 1);
  assert.deepEqual(r.closed[0].accounts.length, 1);
  assert.ok(s.chain.accounts.has(stuck));
  assert.ok(s.chain.balance(s.fee) >= 20_000_000n + 30_000_000n + ATA_RENT - 100_000n);
});

test('an empty fee wallet only reports; two runs at once: the second is turned away', async () => {
  const s = setup();
  const r = await s.run();
  assert.equal(r.ok, true);
  assert.ok(r.notes.some((n) => /needs at least/.test(n)));
  assert.equal(s.chain.sent.length, 0);

  s.chain.fund(s.fee, 1_000_000_000n);
  const [a, b] = await Promise.all([s.run(), s.run()]);
  assert.ok(a.busy || b.busy);
  assert.ok(!(a.busy && b.busy));
});

test('a swap transaction that wants another signer is refused before it is signed', async () => {
  const s = setup();
  s.jup.foreignSigner = true;
  s.chain.recordDeposit(addr('carol'), 1_000_000_000n);
  const r = await s.run();
  assert.equal(r.buy, null);
  assert.ok(r.notes.some((n) => /single-signer/.test(n)));
  assert.equal(s.chain.sent.length, 0);
  assert.throws(() => signSwapTx(Buffer.alloc(10).toString('base64'), Keypair.generate()));
});

test('errors in the summary never carry the seed, the secret or an RPC URL', async () => {
  const s = setup();
  s.chain.fund(s.fee, 1_000_000_000n);
  s.chain.failing.add('tokenAccountsOf');
  s.cfg.rpcUrl = 'https://mainnet.helius-rpc.com/?api-key=SECRETKEY123456';
  const r = await s.run();
  const text = JSON.stringify(r);
  assert.ok(!text.includes(SEED));
  assert.ok(!text.includes('SECRETKEY123456'));
  assert.ok(!text.includes(s.cfg.cronSecret));
});
