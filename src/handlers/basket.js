// GET /api/basket : the index for this hour (members, weights, the coins filtered out and why).
// The CDN keeps the answer until the top of the next hour, so every visitor sees the same index.

import { hourlyIndex } from '../basket.js';
import { loadConfig } from '../config.js';
import { allow, send } from '../http.js';

export function create({ cfg = loadConfig, fetchImpl = (...a) => globalThis.fetch(...a), now = () => Date.now(), sleep } = {}) {
  return async function basket(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const t = now();
      const c = cfg();
      // $QINDEX itself is never in the index
      const value = await hourlyIndex({ fetchImpl, now: t, apiKey: c.jupApiKey, exclude: [c.mint], sleep });
      if (!value.ok) return send(res, 502, { ok: false, error: 'DexScreener did not answer: try again in a minute' }, 'no-store');
      const left = Math.max(30, value.next_rebalance_at - Math.floor(t / 1000));
      return send(res, 200, value, `public, s-maxage=${left}, stale-while-revalidate=60`);
    } catch {
      return send(res, 500, { ok: false, error: 'the index is not available right now' });
    }
  };
}

export default create();
