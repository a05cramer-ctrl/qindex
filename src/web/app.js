// QUANTUM INDEX in the browser: read the index, read your wallet, and build the swaps that buy,
// sell or rebalance the basket. Every swap is one transaction built here from Jupiter's swap
// instructions plus the 0.5% fee transfer, so the fee is only paid on a swap that lands. Phantom
// signs; nothing here holds a key.

import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { hourlyIndex } from '../basket.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
const JUP = 'https://lite-api.jup.ag/swap/v1';
const JUP_PRICE = 'https://lite-api.jup.ag/price/v3?ids=';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
// programs a swap transaction may call at the top level; anything else is refused before signing
const ALLOWED_PROGRAMS = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
  'ComputeBudget111111111111111111111111111111',
  '11111111111111111111111111111111',
  TOKEN,
  TOKEN22,
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
]);
const TX_MAX = 1232;
const LAMPORTS = 1_000_000_000;
export const MIN_LEG_LAMPORTS = 1_000_000; // a leg under 0.001 SOL is skipped (fees would eat it)
export const RENT_PER_COIN_LAMPORTS = 2_100_000; // a new token account costs ~0.00204 SOL, refunded when closed

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64ToBytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const bytesToB64 = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
};

// ---- the site's own endpoints ------------------------------------------------------------------
async function getJson(url, init) {
  const res = await fetch(url, init);
  let j = null;
  try {
    j = await res.json();
  } catch {
    /* not json */
  }
  if (!res.ok) throw new Error((j && (j.error || j.message)) || `HTTP ${res.status}`);
  return j;
}

let rpcId = 0;
export async function rpc(method, params = []) {
  const j = await getJson('/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  if (j.error) throw new Error(j.error.message || 'RPC error');
  return j.result;
}

/** The index: from /api/basket, or computed right here from Jupiter when the endpoint is not there. */
export async function loadIndex() {
  try {
    const j = await getJson('/api/basket');
    if (j && j.ok) return { ...j, from: 'api' };
  } catch {
    /* fall through */
  }
  const j = await hourlyIndex({ now: Date.now() });
  if (!j.ok) throw new Error('Jupiter did not answer');
  return { ...j, from: 'browser' };
}

export const loadFee = () => getJson('/api/fee').catch(() => null);
export const loadStats = () => getJson('/api/stats').catch(() => null);

export async function solUsd() {
  try {
    const j = await getJson(JUP_PRICE + SOL_MINT);
    const p = Number(j && j[SOL_MINT] && j[SOL_MINT].usdPrice);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

// ---- wallet -----------------------------------------------------------------------------------
export function provider() {
  const p = (window.phantom && window.phantom.solana) || window.solana;
  return p && p.isPhantom ? p : p || null;
}

export async function connect() {
  const p = provider();
  if (!p) throw new Error('No Solana wallet found. Install Phantom, then reload.');
  const r = await p.connect();
  return (r && r.publicKey ? r.publicKey : p.publicKey).toBase58();
}

/** SOL (lamports) and every token the wallet holds: Map(mint -> { raw (BigInt), decimals, ui }). */
export async function walletState(owner) {
  const [bal, a, b] = await Promise.all([
    rpc('getBalance', [owner, { commitment: 'confirmed' }]),
    rpc('getTokenAccountsByOwner', [owner, { programId: TOKEN }, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
    rpc('getTokenAccountsByOwner', [owner, { programId: TOKEN22 }, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
  ]);
  const tokens = new Map();
  for (const acc of [...((a && a.value) || []), ...((b && b.value) || [])]) {
    const info = acc.account && acc.account.data && acc.account.data.parsed && acc.account.data.parsed.info;
    if (!info || !info.tokenAmount) continue;
    const raw = BigInt(info.tokenAmount.amount || '0');
    if (raw <= 0n) continue;
    const prev = tokens.get(info.mint);
    const sum = (prev ? prev.raw : 0n) + raw;
    const dec = Number(info.tokenAmount.decimals || 0);
    tokens.set(info.mint, { raw: sum, decimals: dec, ui: Number(sum) / 10 ** dec });
  }
  return { lamports: BigInt((bal && bal.value) || 0), tokens };
}

// mints this browser bought through the site, so a coin that left the index can still be sold
const TRACK_KEY = 'qindex.mints';
export function trackedMints() {
  try {
    const v = JSON.parse(localStorage.getItem(TRACK_KEY) || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
function track(mints) {
  try {
    localStorage.setItem(TRACK_KEY, JSON.stringify([...new Set([...trackedMints(), ...mints])].slice(-200)));
  } catch {
    /* storage off: fine */
  }
}

// ---- Jupiter ----------------------------------------------------------------------------------
async function jup(url, init) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, init);
    if (res.status === 429) {
      await sleep(1500 * (attempt + 1));
      continue;
    }
    let j = null;
    try {
      j = await res.json();
    } catch {
      /* not json */
    }
    if (!res.ok || !j || j.error) throw new Error((j && (j.error || j.message)) || `Jupiter HTTP ${res.status}`);
    return j;
  }
  throw new Error('Jupiter is busy: try again in a minute');
}

const quote = (inputMint, outputMint, amount, slippageBps, maxAccounts = 48) =>
  jup(
    `${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${BigInt(amount)}&slippageBps=${slippageBps}` +
      `&swapMode=ExactIn&restrictIntermediateTokens=true&maxAccounts=${maxAccounts}`,
  );

const toIx = (i) =>
  new TransactionInstruction({
    programId: new PublicKey(i.programId),
    keys: i.accounts.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: b64ToBytes(i.data || ''),
  });

async function lookupTables(addresses) {
  if (!addresses || !addresses.length) return [];
  const r = await rpc('getMultipleAccounts', [addresses, { encoding: 'base64', commitment: 'confirmed' }]);
  return (r.value || [])
    .map((acc, i) => (acc && acc.data ? new AddressLookupTableAccount({ key: new PublicKey(addresses[i]), state: AddressLookupTableAccount.deserialize(b64ToBytes(acc.data[0])) }) : null))
    .filter(Boolean);
}

/**
 * One leg -> one unsigned v0 transaction: Jupiter's swap + the fee transfer (if any).
 * leg: { side: 'buy'|'sell', mint, amount (raw in), symbol }. Returns { tx, quote, feeLamports }.
 */
export async function buildLeg(leg, { owner, feeWallet, feeBps, slippageBps, blockhash }) {
  const payer = new PublicKey(owner);
  const [inM, outM] = leg.side === 'buy' ? [SOL_MINT, leg.mint] : [leg.mint, SOL_MINT];
  for (const maxAccounts of [48, 36]) {
    const q = await quote(inM, outM, leg.amount, slippageBps, maxAccounts);
    if (!q || !q.outAmount) throw new Error(`no route for ${leg.symbol}`);
    const ins = await jup(`${JUP}/swap-instructions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse: q,
        userPublicKey: owner,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 200_000, priorityLevel: 'high' } },
      }),
    });
    const ixs = [
      ...(ins.computeBudgetInstructions || []).map(toIx),
      ...(ins.setupInstructions || []).map(toIx),
      toIx(ins.swapInstruction),
      ...(ins.cleanupInstruction ? [toIx(ins.cleanupInstruction)] : []),
      ...(ins.otherInstructions || []).map(toIx),
    ];
    // the fee: 0.5% of the SOL going in (buy) or of the quoted SOL coming out (sell)
    const base = leg.side === 'buy' ? BigInt(leg.amount) : BigInt(q.otherAmountThreshold || q.outAmount);
    const feeLamports = feeWallet && feeBps > 0 ? (base * BigInt(feeBps)) / 10_000n : 0n;
    if (feeLamports > 0n) ixs.push(SystemProgram.transfer({ fromPubkey: payer, toPubkey: new PublicKey(feeWallet), lamports: feeLamports }));
    if (!ixs.some((i) => i.programId.equals(ComputeBudgetProgram.programId))) ixs.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
    for (const i of ixs) if (!ALLOWED_PROGRAMS.has(i.programId.toBase58())) throw new Error(`refused: the ${leg.symbol} swap calls an unexpected program`);
    const alts = await lookupTables(ins.addressLookupTableAddresses);
    const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alts);
    const tx = new VersionedTransaction(msg);
    let size = 0;
    try {
      size = tx.serialize().length;
    } catch {
      size = TX_MAX + 1;
    }
    if (size <= TX_MAX) return { tx, quote: q, feeLamports };
  }
  throw new Error(`the ${leg.symbol} route does not fit in one transaction`);
}

/** Sign every leg in one Phantom prompt, send them, wait for them. onRow(i, patch) reports progress. */
export async function runLegs(legs, { owner, feeWallet, feeBps, slippageBps = 300, onRow = () => {} }) {
  const bh = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const blockhash = bh.value.blockhash;
  const built = [];
  for (let i = 0; i < legs.length; i++) {
    onRow(i, { status: 'routing' });
    try {
      const b = await buildLeg(legs[i], { owner, feeWallet, feeBps, slippageBps, blockhash });
      built.push({ i, ...b });
      onRow(i, { status: 'ready', out: b.quote.outAmount, fee: b.feeLamports });
    } catch (err) {
      onRow(i, { status: 'skipped', error: err.message || String(err) });
    }
    await sleep(350);
  }
  if (!built.length) throw new Error('no swap could be routed');
  const p = provider();
  onRow(-1, { status: 'sign', count: built.length });
  const signed = await p.signAllTransactions(built.map((b) => b.tx));
  const sigs = [];
  for (let k = 0; k < built.length; k++) {
    const raw = signed[k].serialize();
    try {
      const sig = await rpc('sendTransaction', [bytesToB64(raw), { encoding: 'base64', skipPreflight: true, maxRetries: 5 }]);
      sigs.push({ i: built[k].i, sig, fee: built[k].feeLamports });
      onRow(built[k].i, { status: 'sent', sig });
    } catch (err) {
      onRow(built[k].i, { status: 'failed', error: err.message || String(err) });
    }
  }
  track(legs.filter((l) => l.side === 'buy').map((l) => l.mint));
  // wait up to 75 s for every signature
  const left = new Map(sigs.map((s) => [s.sig, s]));
  const end = Date.now() + 75_000;
  while (left.size && Date.now() < end) {
    await sleep(2000);
    const keys = [...left.keys()];
    const st = await rpc('getSignatureStatuses', [keys]).catch(() => null);
    if (!st) continue;
    keys.forEach((sig, j) => {
      const v = st.value && st.value[j];
      if (!v) return;
      if (v.err) {
        onRow(left.get(sig).i, { status: 'failed', error: 'the swap failed on chain (price moved past slippage?)' });
        left.delete(sig);
      } else if (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized') {
        onRow(left.get(sig).i, { status: 'done' });
        left.delete(sig);
      }
    });
  }
  for (const s of left.values()) onRow(s.i, { status: 'pending' });
  return sigs;
}

// ---- plans --------------------------------------------------------------------------------------
/** Spend `lamports` across the members by weight. */
export function planBuy(members, lamports) {
  return members
    .map((m) => ({ side: 'buy', mint: m.mint, symbol: m.symbol, amount: BigInt(Math.floor(Number(lamports) * m.weight)) }))
    .filter((l) => l.amount >= BigInt(MIN_LEG_LAMPORTS));
}

/** Sell everything held of the given mints. */
export function planSellAll(tokens, mints) {
  return [...new Set(mints)]
    .filter((m) => tokens.has(m))
    .map((m) => ({ side: 'sell', mint: m, symbol: m.slice(0, 4), amount: tokens.get(m).raw }));
}

/**
 * Rebalance: coins that left the index are sold in full; members more than 5 points over their
 * weight are trimmed back; the SOL that brings in then buys the members that are under.
 * values: Map(mint -> usd). Returns { sells, buyWeights: [{ mint, symbol, share }] }.
 */
export function planRebalance(members, tokens, values, extraMints = []) {
  const memberSet = new Set(members.map((m) => m.mint));
  const held = [...new Set([...members.map((m) => m.mint), ...extraMints])].filter((m) => tokens.has(m) && values.has(m));
  const total = held.reduce((a, m) => a + values.get(m), 0);
  const sells = [];
  const deficits = [];
  if (total <= 0) return { sells, buyWeights: [], total };
  for (const m of held) {
    if (!memberSet.has(m)) sells.push({ side: 'sell', mint: m, symbol: m.slice(0, 4), amount: tokens.get(m).raw, why: 'left the index' });
  }
  for (const m of members) {
    const v = values.get(m.mint) || 0;
    const target = m.weight * total;
    const share = v / total;
    if (share - m.weight > 0.05 && tokens.has(m.mint)) {
      const t = tokens.get(m.mint);
      const raw = (t.raw * BigInt(Math.floor(((v - target) / v) * 1e6))) / 1_000_000n;
      if (raw > 0n) sells.push({ side: 'sell', mint: m.mint, symbol: m.symbol, amount: raw, why: `${(share * 100).toFixed(1)}% vs ${(m.weight * 100).toFixed(1)}%` });
    } else if (m.weight - share > 0.02) deficits.push({ mint: m.mint, symbol: m.symbol, gap: target - v });
  }
  const gapSum = deficits.reduce((a, d) => a + d.gap, 0);
  return { sells, buyWeights: gapSum > 0 ? deficits.map((d) => ({ mint: d.mint, symbol: d.symbol, weight: d.gap / gapSum })) : [], total };
}

export const fmt = {
  sol: (lamports) => (Number(lamports) / LAMPORTS).toLocaleString('en-US', { maximumFractionDigits: 4 }),
  usd: (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(v < 1 ? 4 : 2)}`),
  pct: (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`),
};
export const LAMPORTS_PER_SOL = LAMPORTS;
