// The fee wallet's own history, read from the chain: what came in as fees and what was burned.
// Finalized transactions never change, so each one is parsed once per instance and cached.
//
//   deposit tx  (fee wallet did not sign)   SOL that came in = a SOL fee
//   crank tx    (fee wallet signed)         SOL that came in = proceeds of selling token fees
//   close tx    (only closeAccount)         rent coming back: not a fee, left out
//   burn        burn / burnChecked of QINDEX_MINT with the fee wallet as authority

import { COMPUTE_BUDGET_PROGRAM, HISTORY_MAX_NEW_TX, HISTORY_PAGE, TX_PER_BATCH } from './constants.js';

const MAX_PAGES = 20; // 20 x 1000 signatures

const parsedCache = new Map(); // `${address}|${sig}` -> parsed

const keyOf = (k) => (typeof k === 'string' ? k : k && k.pubkey);

/** One getTransaction (jsonParsed) answer -> { kind, sol_in (BigInt), burns: [{ mint, amount }] } or null. */
export function parseFeeTx(tx, address) {
  if (!tx || !tx.meta || !tx.transaction || !tx.transaction.message) return null;
  if (tx.meta.err) return { kind: 'failed', sol_in: 0n, burns: [] };
  const msg = tx.transaction.message;
  const keys = (msg.accountKeys || []).map(keyOf);
  const loaded = tx.meta.loadedAddresses || {};
  if (keys.length < (tx.meta.preBalances || []).length) keys.push(...(loaded.writable || []), ...(loaded.readonly || []));
  const i = keys.indexOf(address);
  if (i < 0) return { kind: 'other', sol_in: 0n, burns: [] };
  const signer =
    typeof msg.accountKeys[i] === 'object' && msg.accountKeys[i] !== null && 'signer' in msg.accountKeys[i]
      ? !!msg.accountKeys[i].signer
      : !!(msg.header && i < msg.header.numRequiredSignatures);
  let delta = BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]);
  // the network fee the fee wallet paid is not part of what a sale brought in
  if (signer && i === 0 && tx.meta.fee !== undefined && tx.meta.fee !== null) delta += BigInt(tx.meta.fee);

  const outer = msg.instructions || [];
  const inner = (tx.meta.innerInstructions || []).flatMap((x) => x.instructions || []);
  const burns = [];
  for (const ix of [...outer, ...inner]) {
    const p = ix && ix.parsed;
    if (!p || typeof p !== 'object' || (p.type !== 'burn' && p.type !== 'burnChecked') || !p.info) continue;
    if ((p.info.authority || p.info.multisigAuthority) !== address) continue;
    const amount = p.info.amount !== undefined ? p.info.amount : p.info.tokenAmount && p.info.tokenAmount.amount;
    if (amount === undefined) continue;
    burns.push({ mint: p.info.mint, amount: BigInt(amount) });
  }

  let kind = 'deposit';
  if (signer) {
    const onlyCloses = outer.every((ix) => ix.programId === COMPUTE_BUDGET_PROGRAM || (ix.parsed && ix.parsed.type === 'closeAccount'));
    kind = onlyCloses ? 'close' : 'crank';
  }
  return { kind, sol_in: delta > 0n && kind !== 'close' ? delta : 0n, burns };
}

/**
 * Totals over the fee wallet's whole finalized history:
 *   { fees_lamports, fee_payments, burned (BigInt, of `mint`), transactions, complete }
 * `complete` is false while older transactions are still to be read (the next refresh goes on).
 */
export async function feeHistory(chain, address, mint, { maxNew = HISTORY_MAX_NEW_TX } = {}) {
  const sigs = [];
  let before = null;
  let reachedEnd = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const list = await chain.signatures(address, { before, limit: HISTORY_PAGE });
    sigs.push(...list.filter((s) => !s.err).map((s) => s.sig));
    if (list.length < HISTORY_PAGE) {
      reachedEnd = true;
      break;
    }
    before = list[list.length - 1].sig;
  }
  const missing = sigs.filter((s) => !parsedCache.has(`${address}|${s}`)).slice(0, maxNew);
  for (let i = 0; i < missing.length; i += TX_PER_BATCH) {
    const part = missing.slice(i, i + TX_PER_BATCH);
    const txs = await chain.transactions(part, TX_PER_BATCH);
    part.forEach((s, j) => {
      const p = parseFeeTx(txs[j], address);
      if (p) parsedCache.set(`${address}|${s}`, p);
    });
  }
  let fees = 0n;
  let payments = 0;
  let burned = 0n;
  let parsed = 0;
  for (const s of sigs) {
    const p = parsedCache.get(`${address}|${s}`);
    if (!p) continue;
    parsed += 1;
    fees += p.sol_in;
    if (p.kind === 'deposit') payments += 1;
    for (const b of p.burns) if (mint && b.mint === mint) burned += b.amount;
  }
  return { fees_lamports: fees, fee_payments: payments, burned, transactions: sigs.length, complete: reachedEnd && parsed === sigs.length };
}

export const clearHistoryCache = () => parsedCache.clear();
