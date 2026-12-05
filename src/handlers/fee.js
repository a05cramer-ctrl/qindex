// GET /api/fee : what the trade flow needs: the fee wallet, the fee rate, the free threshold.

import { loadConfig } from '../config.js';
import { FEE_BPS, FREE_THRESHOLD_UI } from '../constants.js';
import { allow, noSeed, send } from '../http.js';
import { makeKeys } from '../keys.js';

export function create({ cfg = loadConfig, keys = (c) => makeKeys(c.seed) } = {}) {
  return async function fee(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const k = keys(c);
      if (!k) return noSeed(res);
      return send(
        res,
        200,
        {
          ok: true,
          fee_wallet: k.fees().publicKey.toBase58(),
          fee_bps: FEE_BPS,
          free_threshold_ui: FREE_THRESHOLD_UI,
          qindex_mint: c.mint,
        },
        'public, s-maxage=300, stale-while-revalidate=600',
      );
    } catch {
      return send(res, 500, { ok: false, error: 'fee settings are not available right now' });
    }
  };
}

export default create();
