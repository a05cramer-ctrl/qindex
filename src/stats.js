// The live numbers on the site: what the fee wallet took in and how much $QINDEX it burned. Every
// number comes from the chain (SOL price from Jupiter); a part that cannot be read is null and
// named in `errors`. Never a made-up or sample value.

import { SOL_MINT, STATS_CACHE_MS } from './constants.js';
import { feeHistory } from './history.js';
import { brief, round, solNumber, uiAmount } from './util.js';

export async function computeStats({ cfg, keys, chain, jup, clock }) {
  const errors = {};
  const out = {
    ok: true,
    fee_wallet: null,
    fee_wallet_sol: null,
    fees_collected_sol: null,
    fees_collected_usd: null,
    fee_payments: null,
    qindex_mint: cfg.mint,
    qindex_burned: null,
    qindex_burned_raw: null,
    history_complete: null,
    sol_usd: null,
    updated_at: Math.floor(clock.now() / 1000),
  };
  const part = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      errors[name] = brief(err, [cfg.rpcUrl, cfg.seed, cfg.cronSecret]);
      return undefined;
    }
  };

  const prices = await part('prices', () => jup.prices([SOL_MINT]));
  if (prices && prices.get(SOL_MINT)) out.sol_usd = prices.get(SOL_MINT);

  const wallet = keys ? keys.fees().publicKey.toBase58() : null;
  if (!wallet) errors.fees = 'MASTER_SEED is not set';
  else {
    out.fee_wallet = wallet;
    const bal = await part('fee_wallet', () => chain.getBalance(wallet));
    if (bal !== undefined) out.fee_wallet_sol = solNumber(bal);
    const h = await part('fees', () => feeHistory(chain, wallet, cfg.mint));
    if (h) {
      out.fees_collected_sol = solNumber(h.fees_lamports);
      if (out.sol_usd) out.fees_collected_usd = round(out.fees_collected_sol * out.sol_usd);
      out.fee_payments = h.fee_payments;
      out.history_complete = h.complete;
      if (cfg.mint) {
        out.qindex_burned_raw = h.burned.toString();
        const info = h.burned > 0n ? await part('qindex_mint', () => chain.mintInfo(cfg.mint)) : { decimals: 6 };
        if (info) out.qindex_burned = uiAmount(h.burned, info.decimals);
      }
    }
  }

  if (Object.keys(errors).length) out.errors = errors;
  if (out.fees_collected_sol === null && out.sol_usd === null) out.ok = false;
  return out;
}

// ---- 60-second cache (one Vercel instance), shared by concurrent requests ----------------------
let cached = null; // { at, value }
let inFlight = null;

export async function cachedStats(deps, now = deps.clock.now()) {
  if (cached && now - cached.at < (cached.value.errors ? 15_000 : STATS_CACHE_MS)) return cached.value;
  if (!inFlight) {
    inFlight = computeStats(deps)
      .then((value) => {
        cached = { at: deps.clock.now(), value };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

export const clearStatsCache = () => {
  cached = null;
  inFlight = null;
};
