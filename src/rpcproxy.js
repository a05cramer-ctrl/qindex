// The browser's JSON-RPC door to Helius: only the methods a wallet app needs, batches of at most 20, and a per-IP rate limit in memory.
// The upstream URL (with its key) never reaches the browser.

import { RPC_MAX_BATCH, RPC_MAX_BODY, RPC_MAX_KEYS, RPC_RATE_MAX, RPC_RATE_WINDOW_MS } from './constants.js';

export const ALLOWED = new Set([
  'getLatestBlockhash',
  'getAccountInfo',
  'getMultipleAccounts',
  'getBalance',
  'getTokenAccountsByOwner',
  'getParsedTokenAccountsByOwner',
  'getTokenAccountBalance',
  'getSignatureStatuses',
  'sendTransaction',
  'simulateTransaction',
  'getMinimumBalanceForRentExemption',
  'getFeeForMessage',
  'getSlot',
  'isBlockhashValid',
]);

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

/** null when the call may go upstream, else the JSON-RPC error answer for it. */
export function checkCall(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) return rpcError(null, -32600, 'invalid request');
  const { id, method, params } = call;
  if (call.jsonrpc !== '2.0' || typeof method !== 'string') return rpcError(id, -32600, 'invalid request');
  if (!ALLOWED.has(method)) return rpcError(id, -32601, `method not allowed: ${method.slice(0, 60)}`);
  if (params !== undefined && !Array.isArray(params)) return rpcError(id, -32602, 'params must be an array');
  if (method === 'getMultipleAccounts' && (!params || !Array.isArray(params[0]) || params[0].length > RPC_MAX_KEYS)) {
    return rpcError(id, -32602, `getMultipleAccounts takes at most ${RPC_MAX_KEYS} keys`);
  }
  return null;
}

/** The request body as a parsed value; { bad } when it is not JSON or too big. */
export function parseRpcBody(req) {
  let b = req.body;
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    if (b.length > RPC_MAX_BODY) return { bad: 'too_large' };
    try {
      b = JSON.parse(b);
    } catch {
      return { bad: 'parse' };
    }
  } else if (b && typeof b === 'object' && JSON.stringify(b).length > RPC_MAX_BODY) return { bad: 'too_large' };
  if (!b || typeof b !== 'object') return { bad: 'parse' };
  return { value: b };
}

/** Fixed-window counter per key. take(key, n, now) -> { ok, retryAfter }. */
export function makeLimiter({ max = RPC_RATE_MAX, windowMs = RPC_RATE_WINDOW_MS } = {}) {
  const hits = new Map(); // key -> { start, count }
  return {
    take(key, n, now) {
      if (hits.size > 10_000) for (const [k, v] of hits) if (now - v.start >= windowMs) hits.delete(k);
      let h = hits.get(key);
      if (!h || now - h.start >= windowMs) {
        h = { start: now, count: 0 };
        hits.set(key, h);
      }
      if (h.count + n > max) return { ok: false, retryAfter: Math.max(1, Math.ceil((h.start + windowMs - now) / 1000)) };
      h.count += n;
      return { ok: true, retryAfter: 0 };
    },
  };
}

/** Forwards `body` (one call or a batch) upstream. Returns { status, json }. */
export async function forward(body, { rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  const res = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/**
 * The whole proxy decision for one parsed body. Returns { status, body } to send.
 *   one call:  upstream answer, or 400/403 with a JSON-RPC error
 *   batch:     one answer per call, in order; refused calls get their own error entry
 */
export async function proxy(value, { rpcUrl, fetchImpl }) {
  const isBatch = Array.isArray(value);
  const calls = isBatch ? value : [value];
  if (!calls.length) return { status: 400, body: rpcError(null, -32600, 'empty batch') };
  if (calls.length > RPC_MAX_BATCH) return { status: 400, body: rpcError(null, -32600, `batches hold at most ${RPC_MAX_BATCH} calls`) };
  const verdicts = calls.map(checkCall);
  if (!isBatch && verdicts[0]) return { status: verdicts[0].error.code === -32601 ? 403 : 400, body: verdicts[0] };
  const pass = calls.filter((_, i) => !verdicts[i]);
  let upstream = [];
  if (pass.length) {
    let r;
    try {
      r = await forward(isBatch ? pass : pass[0], { rpcUrl, fetchImpl });
    } catch (err) {
      const msg = err && err.name === 'TimeoutError' ? 'upstream timeout' : 'upstream unreachable';
      return { status: 502, body: isBatch ? calls.map((c) => rpcError(c && c.id, -32000, msg)) : rpcError(calls[0].id, -32000, msg) };
    }
    if (!isBatch) {
      if (r.json && typeof r.json === 'object') return { status: r.status === 429 ? 429 : 200, body: r.json };
      return { status: 502, body: rpcError(calls[0].id, -32000, `upstream answered ${r.status}`) };
    }
    if (!Array.isArray(r.json)) {
      const msg = r.json && r.json.error ? String(r.json.error.message || 'upstream error').slice(0, 200) : `upstream answered ${r.status}`;
      upstream = pass.map((c) => rpcError(c.id, -32000, msg));
    } else {
      // match answers to calls by id where possible, else by position
      const byId = new Map(r.json.filter((x) => x && x.id !== undefined && x.id !== null).map((x) => [JSON.stringify(x.id), x]));
      upstream = pass.map((c, i) => (c.id !== undefined && c.id !== null && byId.get(JSON.stringify(c.id))) || r.json[i] || rpcError(c.id, -32000, 'no answer'));
    }
  }
  let k = 0;
  return { status: 200, body: calls.map((_, i) => verdicts[i] || upstream[k++]) };
}
