// Building and signing transactions. Pure and offline: nothing here talks to the network, so the
// unit tests build, sign, decode and "land" the very same bytes the crank would send.

import bs58 from 'bs58';
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createBurnInstruction, createCloseAccountInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PRIORITY_MICROLAMPORTS } from './constants.js';

export const PACKET_LIMIT = 1232;
const pk = (v) => (v instanceof PublicKey ? v : new PublicKey(v));

export function ataAddress(mint, owner, program) {
  return getAssociatedTokenAddressSync(pk(mint), pk(owner), true, pk(program)).toBase58();
}

/** Wraps instructions in a v0 transaction paid and signed by `payer` only. null when it does not fit. */
export function buildInstructionTx({ payer, instructions, blockhash, units = 200_000, priority = PRIORITY_MICROLAMPORTS }) {
  try {
    const message = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priority }), ...instructions],
    }).compileToV0Message();
    if (message.header.numRequiredSignatures !== 1) return null;
    const tx = new VersionedTransaction(message);
    tx.sign([payer]);
    const bytes = tx.serialize();
    if (bytes.length > PACKET_LIMIT) return null;
    return { sig: bs58.encode(tx.signatures[0]), raw: Buffer.from(bytes).toString('base64') };
  } catch {
    return null;
  }
}

/** Burns `amount` raw units of `mint` held in the payer's token account `account`. */
export function buildBurnTx({ payer, account, mint, program, amount, blockhash }) {
  return buildInstructionTx({
    payer,
    instructions: [createBurnInstruction(pk(account), pk(mint), payer.publicKey, BigInt(amount), [], pk(program))],
    blockhash,
    units: 20_000,
  });
}

/** Closes empty token accounts [{ address, program }] of the payer; the rent goes back to the payer. */
export function buildCloseTx({ payer, accounts, blockhash }) {
  if (!accounts.length) return null;
  return buildInstructionTx({
    payer,
    instructions: accounts.map((a) => createCloseAccountInstruction(pk(a.address), payer.publicKey, payer.publicKey, [], pk(a.program))),
    blockhash,
    units: 5_000 + accounts.length * 5_000,
  });
}

/**
 * Signs the swap transaction Jupiter returned. Refuses anything that is not "one signer, and
 * that signer is our wallet paying the fee": the wallet key never signs for anyone else.
 */
export function signSwapTx(base64, keypair) {
  const tx = VersionedTransaction.deserialize(Buffer.from(base64, 'base64'));
  const keys = tx.message.staticAccountKeys;
  if (tx.message.header.numRequiredSignatures !== 1 || !keys.length || !keys[0].equals(keypair.publicKey)) {
    throw new Error('swap transaction is not a single-signer transaction for this wallet');
  }
  tx.sign([keypair]);
  const bytes = tx.serialize();
  return { sig: bs58.encode(tx.signatures[0]), raw: Buffer.from(bytes).toString('base64') };
}
