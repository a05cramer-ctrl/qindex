// Test doubles. No network anywhere.
//   - FakeChain is a tiny ledger: it decodes the very transactions the crank signs and applies
//     them (SPL burn, SPL closeAccount, compute budget, and a made-up swap program standing in for
//     a Jupiter route). It also keeps the fee wallet's history in getTransaction(jsonParsed) shape,
//     so the stats read back exactly what the crank did.
//   - FakeJupiter returns real signable swap transactions the ledger understands, plus prices.
//   - fakeUpstream is a JSON-RPC server for the proxy.

import { createHash, createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import bs58 from 'bs58';
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { ataAddress } from '../src/tx.js';
import { COMPUTE_BUDGET_PROGRAM, SOL_MINT, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/constants.js';

export const SEED = 'ab'.repeat(32); // obviously fake
export const SECRET = 'cron-secret-for-tests';
export const TX_FEE = 5_000n;
export const ATA_RENT = 2_039_280n;
export const FAKE_SWAP_PROGRAM = Keypair.fromSeed(Buffer.alloc(32, 11)).publicKey;

export const addr = (label) => Keypair.fromSeed(createHash('sha256').update(`a:${label}`).digest()).publicKey.toBase58();

export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  return { start, now: () => t, sleep: async (ms) => { t += ms; }, tick: (ms) => { t += ms; } };
}

const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
function verifySig(message, sig, key) {
  const pub = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(key.toBytes())]), format: 'der', type: 'spki' });
  return cryptoVerify(null, Buffer.from(message), pub, Buffer.from(sig));
}

export class FakeChain {
  constructor({ clock } = {}) {
    this.clock = clock || fakeClock();
    this.sol = new Map();
    this.accounts = new Map(); // token account address -> { mint, owner, program, amount, decimals, lamports, withheld }
    this.mints = new Map(); // mint -> { program, decimals, supply }
    this.winter = []; // [{ pubkey, lamports }]
    this.blockhashes = new Set();
    this.landed = new Map(); // sig -> { err }
    this.held = new Map(); // sig -> decoded tx (accepted, not landed yet)
    this.history = []; // newest first: { sig, tx } for the watched address
    this.watch = null; // the fee wallet address whose history is kept
    this.sent = [];
    this.calls = new Map(); // method -> count
    this.onSend = null; // (info) => 'drop' | 'reject' | undefined
    this.failing = new Set(); // method names that throw
  }
  _call(name) {
    this.calls.set(name, (this.calls.get(name) || 0) + 1);
    if (this.failing.has(name)) throw new Error(`rpc ${name}: -32000: node is down`);
    this.clock.tick(5);
  }
  count(name) {
    return this.calls.get(name) || 0;
  }
  addMint(mint, { program = TOKEN_PROGRAM, decimals = 6, supply = 1_000_000_000_000_000n } = {}) {
    this.mints.set(mint, { program, decimals, supply: BigInt(supply) });
  }
  fund(address, lamports) {
    this.sol.set(address, (this.sol.get(address) || 0n) + BigInt(lamports));
  }
  balance(address) {
    return this.sol.get(address) || 0n;
  }
  /** Puts `amount` of `mint` into the ATA of `owner` (created when missing). Returns the ATA. */
  giveTokens(mint, owner, amount, extra = {}) {
    const m = this.mints.get(mint);
    const ata = ataAddress(mint, owner, m.program);
    const a = this.accounts.get(ata) || { mint, owner, program: m.program, amount: 0n, decimals: m.decimals, lamports: ATA_RENT, withheld: 0n };
    a.amount += BigInt(amount);
    Object.assign(a, extra);
    this.accounts.set(ata, a);
    return ata;
  }
  tokensOf(mint, owner) {
    let t = 0n;
    for (const a of this.accounts.values()) if (a.mint === mint && a.owner === owner) t += a.amount;
    return t;
  }

  /** A deposit fee landing in the watched wallet: SOL from someone else (not signed by it). */
  recordDeposit(from, lamports) {
    const sig = bs58.encode(randomBytes(64));
    this.fund(this.watch, lamports);
    this.history.unshift({
      sig,
      tx: {
        meta: { err: null, preBalances: [10_000_000_000, 0], postBalances: [10_000_000_000 - Number(lamports) - 5000, Number(lamports)], innerInstructions: [] },
        transaction: { message: { accountKeys: [{ pubkey: from, signer: true }, { pubkey: this.watch, signer: false }], instructions: [{ programId: '11111111111111111111111111111111', parsed: { type: 'transfer', info: { source: from, destination: this.watch, lamports: Number(lamports) } } }] } },
      },
    });
    return sig;
  }

  // ---- the chain interface the crank and the stats use ---------------------------------------
  async getBalance(a) { this._call('getBalance'); return this.balance(a); }
  async rentExempt(size) { this._call('getMinimumBalanceForRentExemption'); return BigInt((128 + size) * 3480 * 2); }
  async programAccounts(program, size) {
    this._call('getProgramAccounts');
    return this.winter.map((w) => ({ ...w }));
  }
  async tokenAccountsOf(owners, perBatch = 25) {
    this._call('tokenAccountsOf');
    this.calls.set('batches', (this.calls.get('batches') || 0) + Math.ceil(owners.length / perBatch));
    const out = new Map();
    for (const o of owners) {
      const list = [];
      for (const [address, a] of this.accounts) {
        if (a.owner !== o) continue;
        list.push({ address, mint: a.mint, owner: o, program: a.program, amount: a.amount, decimals: a.decimals, lamports: a.lamports, closable: a.withheld === 0n });
      }
      out.set(o, list);
    }
    return out;
  }
  async tokenAccounts(owner) {
    return (await this.tokenAccountsOf([owner], 1)).get(owner);
  }
  async mintInfo(address) {
    this._call('mintInfo');
    const m = this.mints.get(address);
    return m ? { program: m.program, decimals: m.decimals, supply: m.supply } : null;
  }
  async signatures(address, { before = null, limit = 1000 } = {}) {
    this._call('getSignaturesForAddress');
    if (address !== this.watch) return [];
    let list = this.history;
    if (before) list = list.slice(list.findIndex((h) => h.sig === before) + 1);
    return list.slice(0, limit).map((h) => ({ sig: h.sig, err: h.tx.meta.err, slot: 1 }));
  }
  async transactions(sigs) {
    this._call('getTransaction');
    this.calls.set('txFetched', (this.calls.get('txFetched') || 0) + sigs.length);
    return sigs.map((s) => {
      const h = this.history.find((x) => x.sig === s);
      return h ? JSON.parse(JSON.stringify(h.tx)) : null;
    });
  }
  async latestBlockhash() {
    this._call('getLatestBlockhash');
    const blockhash = bs58.encode(randomBytes(32));
    this.blockhashes.add(blockhash);
    return { blockhash, lastValidBlockHeight: 300_000_000 };
  }
  async sigStatuses(sigs) {
    this._call('getSignatureStatuses');
    return sigs.map((s) => (this.landed.has(s) ? { confirmed: true, err: this.landed.get(s).err } : null));
  }
  async sendRaw(raw) {
    this._call('sendTransaction');
    const info = this.decode(raw);
    if (this.landed.has(info.sig) || this.held.has(info.sig)) return info.sig;
    if (!info.verified) throw Object.assign(new Error('rpc sendTransaction: -32003: signature verification failed'), { rpcCode: -32003 });
    if (!this.blockhashes.has(info.blockhash)) throw Object.assign(new Error('rpc sendTransaction: -32002: Blockhash not found'), { rpcCode: -32002 });
    const action = this.onSend ? this.onSend(info) : undefined;
    this.sent.push(info);
    if (action === 'reject') throw Object.assign(new Error('rpc sendTransaction: -32002: Transaction simulation failed'), { rpcCode: -32002 });
    if (action === 'drop') {
      this.held.set(info.sig, info);
      return info.sig;
    }
    this._land(info);
    return info.sig;
  }
  landHeld() {
    for (const [, info] of this.held) this._land(info);
    this.held.clear();
  }

  decode(raw) {
    const tx = VersionedTransaction.deserialize(Buffer.from(raw, 'base64'));
    const keys = tx.message.staticAccountKeys.map((k) => k.toBase58());
    const header = tx.message.header;
    const instructions = tx.message.compiledInstructions.map((ix) => ({
      program: keys[ix.programIdIndex],
      keys: ix.accountKeyIndexes.map((i) => keys[i]),
      signers: ix.accountKeyIndexes.filter((i) => i < header.numRequiredSignatures).map((i) => keys[i]),
      data: Buffer.from(ix.data),
    }));
    const message = tx.message.serialize();
    const verified = tx.signatures.every((s, i) => s.some((b) => b !== 0) && verifySig(message, s, tx.message.staticAccountKeys[i]));
    return { sig: bs58.encode(tx.signatures[0]), keys, payer: keys[0], instructions, blockhash: tx.message.recentBlockhash, numSigners: header.numRequiredSignatures, verified };
  }

  _land(info) {
    const pre = new Map(info.keys.map((k) => [k, this.balance(k)]));
    const parsed = [];
    try {
      this._apply(info, parsed);
    } catch (err) {
      throw Object.assign(new Error(`rpc sendTransaction: -32002: Transaction simulation failed: ${err.message}`), { rpcCode: -32002 });
    }
    this.landed.set(info.sig, { err: null });
    if (this.watch && info.keys.includes(this.watch)) {
      this.history.unshift({
        sig: info.sig,
        tx: {
          meta: {
            err: null,
            fee: Number(TX_FEE) * info.numSigners,
            preBalances: info.keys.map((k) => Number(pre.get(k))),
            postBalances: info.keys.map((k) => Number(this.balance(k))),
            innerInstructions: [],
          },
          transaction: { message: { accountKeys: info.keys.map((k, i) => ({ pubkey: k, signer: i < info.numSigners })), instructions: parsed } },
        },
      });
    }
  }

  _apply(info, parsed) {
    // all-or-nothing: work on copies
    const sol = new Map(this.sol);
    const accounts = new Map([...this.accounts].map(([k, v]) => [k, { ...v }]));
    const mints = new Map([...this.mints].map(([k, v]) => [k, { ...v }]));
    const lam = (a) => sol.get(a) || 0n;
    const add = (a, n) => {
      if (lam(a) + n < 0n) throw new Error('insufficient lamports');
      sol.set(a, lam(a) + n);
    };
    add(info.payer, -TX_FEE * BigInt(info.numSigners));
    for (const ix of info.instructions) {
      if (ix.program === COMPUTE_BUDGET_PROGRAM) {
        parsed.push({ programId: COMPUTE_BUDGET_PROGRAM, data: bs58.encode(ix.data) });
        continue;
      }
      if (ix.program === TOKEN_PROGRAM || ix.program === TOKEN_2022_PROGRAM) {
        const op = ix.data[0];
        if (op === 8) {
          const [account, mint, owner] = ix.keys;
          const a = accounts.get(account);
          if (!a || a.mint !== mint || a.owner !== owner) throw new Error('burn: wrong account');
          if (!ix.signers.includes(owner)) throw new Error('burn not signed');
          const n = ix.data.readBigUInt64LE(1);
          if (a.amount < n) throw new Error('burn: insufficient tokens');
          a.amount -= n;
          mints.get(mint).supply -= n;
          parsed.push({ programId: ix.program, program: 'spl-token', parsed: { type: 'burn', info: { account, mint, authority: owner, amount: n.toString() } } });
        } else if (op === 9) {
          const [account, dest, owner] = ix.keys;
          const a = accounts.get(account);
          if (!a || a.owner !== owner) throw new Error('close: wrong account');
          if (!ix.signers.includes(owner)) throw new Error('close not signed');
          if (a.mint !== SOL_MINT && a.amount !== 0n) throw new Error('close: non-native account with a balance');
          if (a.withheld > 0n) throw new Error('close: withheld fees');
          add(dest, a.lamports + (a.mint === SOL_MINT ? a.amount : 0n));
          accounts.delete(account);
          parsed.push({ programId: ix.program, program: 'spl-token', parsed: { type: 'closeAccount', info: { account, destination: dest, owner } } });
        } else throw new Error(`unsupported token instruction ${op}`);
        continue;
      }
      if (ix.program === FAKE_SWAP_PROGRAM.toBase58()) {
        const [user, inMint, outMint] = ix.keys;
        if (!ix.signers.includes(user)) throw new Error('swap not signed');
        const inAmount = ix.data.readBigUInt64LE(1);
        const outAmount = ix.data.readBigUInt64LE(9);
        if (inMint === SOL_MINT) add(user, -inAmount);
        else {
          const m = mints.get(inMint);
          const a = accounts.get(ataAddress(inMint, user, m.program));
          if (!a || a.amount < inAmount) throw new Error('swap: insufficient tokens');
          a.amount -= inAmount;
        }
        if (outMint === SOL_MINT) add(user, outAmount);
        else {
          const m = mints.get(outMint);
          const ata = ataAddress(outMint, user, m.program);
          if (!accounts.has(ata)) {
            add(user, -ATA_RENT);
            accounts.set(ata, { mint: outMint, owner: user, program: m.program, amount: 0n, decimals: m.decimals, lamports: ATA_RENT, withheld: 0n });
          }
          accounts.get(ata).amount += outAmount;
        }
        parsed.push({ programId: FAKE_SWAP_PROGRAM.toBase58(), data: bs58.encode(ix.data) });
        continue;
      }
      throw new Error(`unknown program ${ix.program}`);
    }
    this.sol = sol;
    this.accounts = accounts;
    this.mints = mints;
  }
}

// ---- Jupiter ---------------------------------------------------------------------------------
export class FakeJupiter {
  constructor(chain) {
    this.chain = chain;
    this.usd = new Map([[SOL_MINT, 200]]); // mint -> USD per whole token
    this.noRoute = new Set();
    this.quotes = 0;
    this.priceCalls = 0;
    this.foreignSigner = false;
  }
  async prices(mints) {
    this.priceCalls += 1;
    return new Map(mints.filter((m) => this.usd.has(m)).map((m) => [m, this.usd.get(m)]));
  }
  decimals(mint) {
    return mint === SOL_MINT ? 9 : this.chain.mints.get(mint).decimals;
  }
  async quote({ inputMint, outputMint, amount }) {
    this.quotes += 1;
    if (this.noRoute.has(inputMint) || this.noRoute.has(outputMint)) return null;
    const pin = this.usd.get(inputMint);
    const pout = this.usd.get(outputMint);
    if (!pin || !pout) return null;
    const inUi = Number(amount) / 10 ** this.decimals(inputMint);
    const out = BigInt(Math.floor(((inUi * pin) / pout) * 10 ** this.decimals(outputMint)));
    return { inputMint, outputMint, inAmount: String(amount), outAmount: String(out) };
  }
  async swapTransaction({ quote, user }) {
    const { blockhash, lastValidBlockHeight } = await this.chain.latestBlockhash();
    const keys = [
      { pubkey: new PublicKey(user), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(quote.inputMint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(quote.outputMint), isSigner: false, isWritable: false },
    ];
    let payer = new PublicKey(user);
    if (this.foreignSigner) {
      payer = Keypair.generate().publicKey;
      keys.push({ pubkey: payer, isSigner: true, isWritable: true });
    }
    const ix = new TransactionInstruction({ programId: FAKE_SWAP_PROGRAM, keys, data: Buffer.concat([Buffer.from([0]), u64(quote.inAmount), u64(quote.outAmount)]) });
    const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: [ix] }).compileToV0Message();
    return { swapTransaction: Buffer.from(new VersionedTransaction(message).serialize()).toString('base64'), lastValidBlockHeight };
  }
}

// ---- JSON-RPC upstream for the proxy -----------------------------------------------------------
export function fakeUpstream({ status = 200, down = false } = {}) {
  const f = {
    requests: [],
    urls: [],
    async fetchImpl(url, init) {
      f.urls.push(url);
      if (down) throw new TypeError('fetch failed');
      const body = JSON.parse(init.body);
      f.requests.push(body);
      const answer = (c) => ({ jsonrpc: '2.0', id: c.id, result: { method: c.method, echo: c.params || [] } });
      const json = Array.isArray(body) ? body.map(answer) : answer(body);
      return { status, ok: status === 200, json: async () => json };
    },
  };
  return f;
}

// ---- Vercel-style req/res --------------------------------------------------------------------
export function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(b) { this.body = b === undefined ? null : b; },
    get json() { return this.body ? JSON.parse(this.body) : null; },
  };
}

export async function call(handler, req) {
  const res = fakeRes();
  await handler({ headers: {}, url: '/', ...req }, res);
  return res;
}
