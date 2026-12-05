// GET /api/stats : live numbers from the chain, cached for 60 seconds.

import { makeChain } from '../chain.js';
import { loadConfig } from '../config.js';
import { allow, send } from '../http.js';
import { makeJupiter } from '../jupiter.js';
import { makeKeys } from '../keys.js';
import { cachedStats } from '../stats.js';
import { realClock } from '../util.js';

export function create({
  cfg = loadConfig,
  keys = (c) => makeKeys(c.seed),
  chain = (c) => makeChain({ rpcUrl: c.rpcUrl }),
  jup = (c) => makeJupiter({ base: c.jupBase }),
  clock = realClock,
} = {}) {
  return async function stats(req, res) {
    if (!allow(req, res, ['GET'])) return;
    try {
      const c = cfg();
      const value = await cachedStats({ cfg: c, keys: keys(c), chain: chain(c), jup: jup(c), clock });
      if (!value.ok) return send(res, 502, value, 'no-store');
      return send(res, 200, value, value.errors ? 'public, s-maxage=15' : 'public, s-maxage=60, stale-while-revalidate=120');
    } catch {
      return send(res, 500, { ok: false, error: 'stats are not available right now' });
    }
  };
}

export default create();
