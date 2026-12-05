// Jupiter (lite-api.jup.ag, keyless): quote + swap transaction for the fee wallet (token fees ->
// SOL, SOL -> $QINDEX) and USD prices (price v3). `fetchImpl` is injected. Nothing here signs or
// sends anything.

import { JUP_BASE, MAX_SWAP_PRIORITY_LAMPORTS, PRICE_IDS_PER_CALL, SLIPPAGE_BPS } from './constants.js';

export function makeJupiter({ base = JUP_BASE, apiKey = null, fetchImpl = globalThis.fetch } = {}) {
  async function call(url, { method = 'GET', body = null, timeoutMs = 8000 } = {}) {
    let res;
    try {
      const headers = body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' };
      if (apiKey) headers['x-api-key'] = apiKey;
      res = await fetchImpl(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { ok: false, status: 0, json: null };
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* not json */
    }
    return { ok: res.ok, status: res.status, json };
  }

  return {
    /** inputMint -> outputMint for exactly `amount` (raw units in). null = no route (or Jupiter said no). */
    async quote({ inputMint, outputMint, amount, slippageBps = SLIPPAGE_BPS }) {
      const url =
        `${base}/swap/v1/quote?inputMint=${encodeURIComponent(inputMint)}&outputMint=${encodeURIComponent(outputMint)}` +
        `&amount=${BigInt(amount).toString()}&slippageBps=${Math.floor(slippageBps)}&swapMode=ExactIn&restrictIntermediateTokens=true`;
      const r = await call(url);
      const j = r.json;
      if (!r.ok || !j || j.error || j.errorCode || !j.outAmount) return null;
      if (j.inputMint && j.inputMint !== inputMint) return null;
      if (j.outputMint && j.outputMint !== outputMint) return null;
      if (j.inAmount && String(j.inAmount) !== BigInt(amount).toString()) return null;
      try {
        if (BigInt(String(j.outAmount)) <= 0n) return null;
      } catch {
        return null;
      }
      return j;
    },
    /** The unsigned swap transaction for a quote. Throws when Jupiter does not return one. */
    async swapTransaction({ quote, user }) {
      const r = await call(`${base}/swap/v1/swap`, {
        method: 'POST',
        timeoutMs: 12000,
        body: {
          quoteResponse: quote,
          userPublicKey: user,
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
          prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: MAX_SWAP_PRIORITY_LAMPORTS, priorityLevel: 'high' } },
        },
      });
      if (!r.ok || !r.json || !r.json.swapTransaction) throw new Error(`jupiter swap: status ${r.status}`);
      const lv = Number(r.json.lastValidBlockHeight);
      return { swapTransaction: r.json.swapTransaction, lastValidBlockHeight: Number.isFinite(lv) && lv > 0 ? lv : null };
    },
    /**
     * USD price per mint from price v3 (comma-separated ids, 50 per call). Map(mint -> usdPrice);
     * mints Jupiter has no price for are left out. A failed call leaves its mints out too.
     */
    async prices(mints) {
      const out = new Map();
      const want = [...new Set(mints)];
      for (let i = 0; i < want.length; i += PRICE_IDS_PER_CALL) {
        const part = want.slice(i, i + PRICE_IDS_PER_CALL);
        const r = await call(`${base}/price/v3?ids=${part.map(encodeURIComponent).join(',')}`, { timeoutMs: 6000 });
        if (!r.ok || !r.json || typeof r.json !== 'object') continue;
        for (const m of part) {
          const p = r.json[m] && Number(r.json[m].usdPrice);
          if (Number.isFinite(p) && p > 0) out.set(m, p);
        }
      }
      return out;
    },
  };
}
