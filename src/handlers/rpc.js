// POST /api/rpc : JSON-RPC proxy to Helius (allowlisted methods, batches <= 20, per-IP limit).

import { loadConfig } from '../config.js';
import { allow, clientIp, send } from '../http.js';
import { makeLimiter, parseRpcBody, proxy } from '../rpcproxy.js';
import { realClock } from '../util.js';

export function create({ cfg = loadConfig, fetchImpl = (...a) => globalThis.fetch(...a), clock = realClock, limiter = makeLimiter() } = {}) {
  return async function rpc(req, res) {
    if (!allow(req, res, ['POST'])) return;
    try {
      const c = cfg();
      if (!c.rpcConfigured) return send(res, 503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'RPC is not configured (HELIUS_API_KEY or RPC_URL)' } });
      const parsed = parseRpcBody(req);
      if (parsed.bad) {
        const tooBig = parsed.bad === 'too_large';
        return send(res, tooBig ? 413 : 400, { jsonrpc: '2.0', id: null, error: { code: tooBig ? -32600 : -32700, message: tooBig ? 'request too large' : 'parse error' } });
      }
      const n = Array.isArray(parsed.value) ? Math.max(1, parsed.value.length) : 1;
      const gate = limiter.take(clientIp(req), n, clock.now());
      if (!gate.ok) {
        res.setHeader('Retry-After', String(gate.retryAfter));
        return send(res, 429, { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate limited: slow down' } });
      }
      const out = await proxy(parsed.value, { rpcUrl: c.rpcUrl, fetchImpl });
      return send(res, out.status, out.body);
    } catch {
      return send(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'internal error' } });
    }
  };
}

export default create();
