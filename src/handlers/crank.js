// POST /api/crank (Authorization: Bearer CRON_SECRET) : sell token fees, buy $QINDEX, burn, close.
// GET  /api/crank : the fee wallet's address (no secrets).

import { makeChain } from '../chain.js';
import { loadConfig } from '../config.js';
import { FEE_RESERVE_LAMPORTS } from '../constants.js';
import { runCrank } from '../crank.js';
import { allow, authorized, noSeed, send } from '../http.js';
import { makeJupiter } from '../jupiter.js';
import { makeKeys } from '../keys.js';
import { realClock, solNumber } from '../util.js';

export function create({
  cfg = loadConfig,
  keys = (c) => makeKeys(c.seed),
  chain = (c) => makeChain({ rpcUrl: c.rpcUrl }),
  jup = (c) => makeJupiter({ base: c.jupBase }),
  clock = realClock,
} = {}) {
  return async function crank(req, res) {
    if (!allow(req, res, ['GET', 'POST'])) return;
    let c;
    try {
      c = cfg();
    } catch {
      return send(res, 500, { ok: false, error: 'configuration could not be read' });
    }
    if (String(req.method).toUpperCase() === 'GET') {
      const k = keys(c);
      if (!k) return noSeed(res);
      return send(res, 200, { ok: true, fee_wallet: k.fees().publicKey.toBase58(), qindex_mint: c.mint, reserve_sol: solNumber(FEE_RESERVE_LAMPORTS) }, 'public, s-maxage=300');
    }
    if (!authorized(req, c.cronSecret)) return send(res, 401, { ok: false, error: 'unauthorized' });
    try {
      const k = keys(c);
      if (!k) return noSeed(res);
      const summary = await runCrank({ cfg: c, keys: k, chain: chain(c), jup: jup(c), clock });
      return send(res, summary.ok ? 200 : 500, summary);
    } catch {
      return send(res, 500, { ok: false, error: 'the crank could not start' });
    }
  };
}

export default create();
