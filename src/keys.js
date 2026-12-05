// The fee wallet comes from one server seed (MASTER_SEED, hex, at least 32 bytes):
//   fee wallet = ed25519 key from sha256(seed || "qindex:fees")
// The seed and the secret key never leave this module's return values; nothing logs them.

import { createHash } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { FEES_LABEL } from './constants.js';

export function seedBytes(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0 || clean.length < 64) return null;
  return Buffer.from(clean, 'hex');
}

export const derive = (seed, label) =>
  Keypair.fromSeed(createHash('sha256').update(seed).update(Buffer.from(label, 'utf8')).digest());

/** Returns null when the seed is missing or too short, so callers can answer "not configured". */
export function makeKeys(seedHexText) {
  const seed = seedBytes(seedHexText);
  if (!seed) return null;
  let fees = null;
  return {
    fees() {
      if (!fees) fees = derive(seed, FEES_LABEL);
      return fees;
    },
  };
}
