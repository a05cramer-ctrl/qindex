// Reading and writing Solana through plain JSON-RPC (single calls and batches), with a timeout on
// every call. `fetchImpl` is injected; tests never touch the network. The crank and the stats
// only depend on the object this returns, which is what test/fakes.mjs imitates.

import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './constants.js';

export class RpcError extends Error {
  constructor(method, detail) {
    super(`rpc ${method}: ${detail}`);
    this.method = method;
  }
}

export function makeChain({ rpcUrl, fetchImpl = globalThis.fetch, timeoutMs = 10_000 }) {
  let id = 0;

  async function post(body, label, timeout = timeoutMs) {
    let res;
    try {
      res = await fetchImpl(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new RpcError(label, err && err.name === 'TimeoutError' ? 'timeout' : 'network');
    }
    try {
      return { status: res.status, json: await res.json() };
    } catch {
      throw new RpcError(label, `http ${res.status}`);
    }
  }

  const fail = (method, e, status) => {
    const err = new RpcError(method, e ? `${e.code}: ${String(e.message).slice(0, 200)}` : `http ${status}`);
    err.rpcCode = e ? e.code : null;
    return err;
  };

  async function rpc(method, params) {
    const { status, json } = await post({ jsonrpc: '2.0', id: ++id, method, params }, method);
    if (!json || json.error || !('result' in json)) throw fail(method, json && json.error, status);
    return json.result;
  }

  /** calls: [[method, params], ...] -> results in the same order. Throws if any call failed. */
  async function batch(calls) {
    if (!calls.length) return [];
    const first = ++id;
    const body = calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: first + i, method, params }));
    id += calls.length;
    const { status, json } = await post(body, `batch(${calls[0][0]})`, timeoutMs * 2);
    if (!Array.isArray(json)) throw fail(`batch(${calls[0][0]})`, json && json.error, status);
    const byId = new Map(json.map((r) => [r && r.id, r]));
    return calls.map(([method], i) => {
      const r = byId.get(first + i);
      if (!r || r.error || !('result' in r)) throw fail(method, r && r.error, status);
      return r.result;
    });
  }

  const chain = {
    rpcUrl,
    rpc,
    batch,

    async getBalance(address) {
      const r = await rpc('getBalance', [address, { commitment: 'confirmed' }]);
      return BigInt(r.value);
    },
    async rentExempt(size) {
      return BigInt(await rpc('getMinimumBalanceForRentExemption', [size]));
    },
    /** Every account of `program` with exactly `size` bytes: [{ pubkey, lamports }] (no data). */
    async programAccounts(program, size) {
      const r = await rpc('getProgramAccounts', [
        program,
        { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: size }] },
      ]);
      const list = Array.isArray(r) ? r : r && Array.isArray(r.value) ? r.value : [];
      return list.map((a) => ({ pubkey: a.pubkey, lamports: BigInt(a.account.lamports) }));
    },
    /**
     * Token accounts (Token + Token-2022) of many owners, `perBatch` owners per JSON-RPC batch.
     * Map(owner -> [{ address, mint, program, amount, decimals, closable }]).
     */
    async tokenAccountsOf(owners, perBatch = 25) {
      const out = new Map();
      for (let i = 0; i < owners.length; i += perBatch) {
        const part = owners.slice(i, i + perBatch);
        const calls = [];
        for (const o of part) {
          for (const programId of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
            calls.push(['getTokenAccountsByOwner', [o, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }]]);
          }
        }
        const results = await batch(calls);
        part.forEach((o, j) => {
          const list = [];
          for (const [k, program] of [[0, TOKEN_PROGRAM], [1, TOKEN_2022_PROGRAM]]) {
            const r = results[j * 2 + k];
            for (const v of (r && r.value) || []) {
              const parsed = parseTokenAccount(v, program);
              if (parsed) list.push(parsed);
            }
          }
          out.set(o, list);
        });
      }
      return out;
    },
    async tokenAccounts(owner) {
      return (await chain.tokenAccountsOf([owner], 1)).get(owner) || [];
    },
    /** { program, decimals, supply } of an SPL mint, or null when it is not a mint. */
    async mintInfo(address) {
      const r = await rpc('getAccountInfo', [address, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
      const v = r && r.value;
      if (!v || (v.owner !== TOKEN_PROGRAM && v.owner !== TOKEN_2022_PROGRAM)) return null;
      const p = v.data && v.data.parsed;
      if (!p || p.type !== 'mint' || !p.info) return null;
      return { program: v.owner, decimals: Number(p.info.decimals), supply: BigInt(p.info.supply) };
    },
    /** Finalized signatures of `address`, newest first. */
    async signatures(address, { before = null, limit = 1000 } = {}) {
      const opts = { limit, commitment: 'finalized' };
      if (before) opts.before = before;
      const r = await rpc('getSignaturesForAddress', [address, opts]);
      return (r || []).map((s) => ({ sig: s.signature, err: s.err || null, slot: s.slot }));
    },
    /** getTransaction (jsonParsed) for many signatures, `perBatch` per JSON-RPC batch. */
    async transactions(sigs, perBatch = 50) {
      const out = [];
      for (let i = 0; i < sigs.length; i += perBatch) {
        const part = sigs.slice(i, i + perBatch);
        const r = await batch(part.map((s) => ['getTransaction', [s, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 }]]));
        out.push(...r);
      }
      return out;
    },
    async latestBlockhash() {
      const r = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
      return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight };
    },
    /** null = the cluster does not know this signature. */
    async sigStatuses(sigs) {
      const r = await rpc('getSignatureStatuses', [sigs, { searchTransactionHistory: true }]);
      return r.value.map((v) =>
        v ? { confirmed: v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized', err: v.err || null } : null,
      );
    },
    /** Sends an already signed transaction (base64). Preflight stays on. */
    sendRaw(rawBase64) {
      return rpc('sendTransaction', [rawBase64, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 }]);
    },
  };
  return chain;
}

/** One jsonParsed getTokenAccountsByOwner entry -> our shape (null when unreadable). */
export function parseTokenAccount(v, program) {
  const info = v && v.account && v.account.data && v.account.data.parsed && v.account.data.parsed.info;
  if (!info || !info.tokenAmount) return null;
  let withheld = 0n;
  for (const e of info.extensions || []) {
    if (e && e.extension === 'transferFeeAmount' && e.state) withheld += BigInt(e.state.withheldAmount || 0);
  }
  return {
    address: v.pubkey,
    mint: info.mint,
    owner: info.owner,
    program: v.account.owner || program,
    amount: BigInt(info.tokenAmount.amount),
    decimals: Number(info.tokenAmount.decimals),
    lamports: BigInt(v.account.lamports || 0),
    // a Token-2022 account with withheld transfer fees cannot be closed
    closable: withheld === 0n && info.state !== 'frozen',
  };
}
