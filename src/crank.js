// The crank: one bounded, repeatable run every hour (:17). No database: every step starts from what
// the chain says right now, so running it twice (or after a half-finished run) only does what is
// still left to do.
//   1. sell: each token fee in the fee wallet worth more than $1 -> SOL (Jupiter)
//   2. buy:  SOL above the 0.01 SOL reserve -> $QINDEX (Jupiter)         (only with QINDEX_MINT)
//   3. burn: every $QINDEX the fee wallet holds -> SPL burn              (only with QINDEX_MINT)
//   4. close: empty token accounts (and wrapped SOL) -> rent back to the fee wallet

import {
  CLOSES_PER_TX,
  FEE_RESERVE_LAMPORTS,
  MAX_SELLS_PER_RUN,
  MIN_BUY_LAMPORTS,
  MIN_PAY_LAMPORTS,
  MIN_SELL_USD,
  SOL_MINT,
  TX_WAIT_MS,
} from './constants.js';
import { secretsOf } from './config.js';
import { buildBurnTx, buildCloseTx, signSwapTx } from './tx.js';
import { brief, solNumber, uiAmount } from './util.js';

let running = false; // one run per instance; the GitHub Action adds `concurrency: crank`

/** Polls until every signature is confirmed or failed, or `ms` is over. Map(sig -> confirmed|failed|pending). */
export async function waitFor(chain, clock, sigs, ms) {
  const out = new Map(sigs.map((s) => [s, 'pending']));
  const end = clock.now() + Math.max(0, ms);
  while ([...out.values()].includes('pending')) {
    const open = [...out].filter(([, v]) => v === 'pending').map(([s]) => s);
    const st = await chain.sigStatuses(open);
    open.forEach((s, i) => {
      const v = st[i];
      if (v && v.err) out.set(s, 'failed');
      else if (v && v.confirmed) out.set(s, 'confirmed');
    });
    if (![...out.values()].includes('pending') || clock.now() >= end) break;
    await clock.sleep(1_500);
  }
  return out;
}

/** deps: { cfg, keys, chain, jup, clock }. Returns the JSON summary. */
export async function runCrank(deps) {
  if (running) return { ok: true, busy: true, note: 'another run is in progress on this instance' };
  running = true;
  try {
    return await run(deps);
  } finally {
    running = false;
  }
}

async function run({ cfg, keys, chain, jup, clock }) {
  const started = clock.now();
  const secrets = secretsOf(cfg);
  const left = () => started + cfg.budgetMs - clock.now();
  const wallet = keys.fees();
  const address = wallet.publicKey.toBase58();
  const summary = {
    ok: true,
    at: Math.floor(started / 1000),
    fee_wallet: address,
    qindex_mint: cfg.mint,
    balance_sol: null,
    sold: [],
    skipped: [],
    buy: null,
    burn: [],
    closed: [],
    signatures: [],
    notes: [],
  };
  const step = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      summary.notes.push(`${name}: ${brief(err, secrets)}`);
      return undefined;
    }
  };
  const send = async (raw, sig) => {
    await chain.sendRaw(raw);
    summary.signatures.push(sig);
    return sig;
  };

  try {
    const balance = await chain.getBalance(address);
    summary.balance_sol = solNumber(balance);
    if (balance < MIN_PAY_LAMPORTS) {
      summary.notes.push(`the fee wallet holds ${solNumber(balance)} SOL: it needs at least ${solNumber(MIN_PAY_LAMPORTS)} SOL to pay network fees`);
      return finish(summary, clock, started);
    }

    // ---- 1. sell token fees worth more than $1 ---------------------------------------------
    const accounts = await chain.tokenAccounts(address);
    const sellable = accounts.filter((a) => a.amount > 0n && a.mint !== SOL_MINT && a.mint !== cfg.mint);
    if (sellable.length) {
      const prices = (await step('prices', () => jup.prices([SOL_MINT, ...sellable.map((a) => a.mint)]))) || new Map();
      const solUsd = prices.get(SOL_MINT) || null;
      const pending = [];
      for (const a of sellable) {
        const ui = uiAmount(a.amount, a.decimals);
        if (pending.length >= MAX_SELLS_PER_RUN || left() < TX_WAIT_MS) {
          summary.skipped.push({ mint: a.mint, ui, reason: 'next run (time or per-run limit)' });
          continue;
        }
        const price = prices.get(a.mint);
        const listed = price !== undefined ? ui * price : null;
        if (listed !== null && listed <= MIN_SELL_USD) {
          summary.skipped.push({ mint: a.mint, ui, usd: listed, reason: `worth $${MIN_SELL_USD} or less` });
          continue;
        }
        const r = await step(`sell ${a.mint}`, async () => {
          const quote = await jup.quote({ inputMint: a.mint, outputMint: SOL_MINT, amount: a.amount });
          if (!quote) return { reason: 'no Jupiter route to SOL' };
          const outLamports = BigInt(quote.outAmount);
          const quoted = solUsd ? solNumber(outLamports) * solUsd : null;
          const usd = listed !== null ? listed : quoted;
          if (usd === null) return { reason: 'no USD price for this token or for SOL' };
          if ((quoted !== null ? quoted : usd) <= MIN_SELL_USD) return { reason: `quote is worth $${MIN_SELL_USD} or less`, usd: quoted };
          const swap = await jup.swapTransaction({ quote, user: address });
          const signed = signSwapTx(swap.swapTransaction, wallet);
          await send(signed.raw, signed.sig);
          return { sig: signed.sig, usd, out: outLamports };
        });
        if (!r) continue;
        if (r.sig) {
          const row = { mint: a.mint, amount: a.amount.toString(), ui, est_usd: r.usd, quoted_sol: solNumber(r.out), sig: r.sig, status: 'sent' };
          summary.sold.push(row);
          pending.push(row);
        } else summary.skipped.push({ mint: a.mint, ui, ...(r.usd !== undefined ? { usd: r.usd } : {}), reason: r.reason });
      }
      if (pending.length) {
        const st = await waitFor(chain, clock, pending.map((p) => p.sig), Math.min(TX_WAIT_MS, left() - 5_000));
        for (const p of pending) p.status = st.get(p.sig);
      }
    }

    // ---- 2 + 3. buy $QINDEX with SOL above the reserve, then burn every $QINDEX held ---------
    if (!cfg.mint) {
      summary.notes.push('QINDEX_MINT is not set: buy and burn skipped, the SOL stays in the fee wallet until it is');
    } else {
      const mint = await step('QINDEX_MINT', () => chain.mintInfo(cfg.mint));
      if (mint === null) summary.notes.push('QINDEX_MINT is not a mint on chain: buy and burn skipped');
      if (mint) {
        if (summary.sold.some((s) => s.status === 'pending')) {
          summary.notes.push('a sale is still unconfirmed: the buy waits for the next run');
        } else if (left() > TX_WAIT_MS) {
          summary.buy = await step('buy', async () => {
            const now = await chain.getBalance(address);
            const spend = now - FEE_RESERVE_LAMPORTS;
            if (spend < MIN_BUY_LAMPORTS) return { lamports: '0', sol: 0, sig: null, status: null, note: `nothing above the ${solNumber(FEE_RESERVE_LAMPORTS)} SOL reserve` };
            const quote = await jup.quote({ inputMint: SOL_MINT, outputMint: cfg.mint, amount: spend });
            if (!quote) return { lamports: spend.toString(), sol: solNumber(spend), sig: null, status: null, note: 'no Jupiter route to $QINDEX yet' };
            const swap = await jup.swapTransaction({ quote, user: address });
            const signed = signSwapTx(swap.swapTransaction, wallet);
            await send(signed.raw, signed.sig);
            const st = await waitFor(chain, clock, [signed.sig], Math.min(TX_WAIT_MS, left() - 5_000));
            return { lamports: spend.toString(), sol: solNumber(spend), quoted_qindex: uiAmount(BigInt(quote.outAmount), mint.decimals), sig: signed.sig, status: st.get(signed.sig) };
          }) || null;
        }
        if (summary.buy && summary.buy.status === 'pending') {
          summary.notes.push('the buy is still unconfirmed: the next run burns what it bought');
        }
        // burn whatever $QINDEX is held now (this run's buy, $QINDEX fees, or an earlier run's leftovers)
        const held = ((await step('qindex balance', () => chain.tokenAccounts(address))) || []).filter((a) => a.mint === cfg.mint && a.amount > 0n);
        const burns = [];
        for (const a of held) {
          const r = await step('burn', async () => {
            const { blockhash } = await chain.latestBlockhash();
            const built = buildBurnTx({ payer: wallet, account: a.address, mint: a.mint, program: a.program, amount: a.amount, blockhash });
            if (!built) throw new Error('burn transaction could not be built');
            await send(built.raw, built.sig);
            return { account: a.address, amount: a.amount.toString(), ui: uiAmount(a.amount, a.decimals), sig: built.sig, status: 'sent' };
          });
          if (r) {
            summary.burn.push(r);
            burns.push(r);
          }
        }
        if (burns.length) {
          const st = await waitFor(chain, clock, burns.map((b) => b.sig), Math.min(TX_WAIT_MS, left() - 3_000));
          for (const b of burns) b.status = st.get(b.sig);
        }
      }
    }

    // ---- 4. close empty token accounts and unwrap wrapped SOL ------------------------------
    const now = (await step('token accounts', () => chain.tokenAccounts(address))) || [];
    const closable = now.filter((a) => a.closable && a.mint !== cfg.mint && (a.amount === 0n || a.mint === SOL_MINT));
    const closes = [];
    for (let i = 0; i < closable.length && left() > 4_000; i += CLOSES_PER_TX) {
      const part = closable.slice(i, i + CLOSES_PER_TX);
      const r = await step('close', async () => {
        const { blockhash } = await chain.latestBlockhash();
        const built = buildCloseTx({ payer: wallet, accounts: part, blockhash });
        if (!built) throw new Error('close transaction could not be built');
        await send(built.raw, built.sig);
        return { accounts: part.map((a) => a.address), rent_sol: solNumber(part.reduce((t, a) => t + a.lamports, 0n)), sig: built.sig, status: 'sent' };
      });
      if (r) {
        summary.closed.push(r);
        closes.push(r);
      }
    }
    if (closes.length) {
      const st = await waitFor(chain, clock, closes.map((c) => c.sig), Math.min(TX_WAIT_MS, left() - 1_000));
      for (const c of closes) c.status = st.get(c.sig);
    }
  } catch (err) {
    summary.ok = false;
    summary.error = brief(err, secrets);
  }
  return finish(summary, clock, started);
}

function finish(summary, clock, started) {
  summary.signatures = [...new Set(summary.signatures)];
  if (!summary.notes.length) delete summary.notes;
  summary.took_ms = clock.now() - started;
  return summary;
}
