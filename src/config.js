// Configuration: everything comes from the environment. No key, seed or secret lives in a file.

import { CRANK_BUDGET_MS, JUP_BASE, PUBLIC_RPC } from './constants.js';

const BASE58_32 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const env = (e, k) => {
  const v = e[k];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

const heliusUrl = (key) => `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`;

export function loadConfig({ env: e = process.env } = {}) {
  const heliusKey = env(e, 'HELIUS_API_KEY');
  const rpcEnv = env(e, 'RPC_URL');
  const mint = env(e, 'QINDEX_MINT');
  return {
    // HELIUS_API_KEY wins; RPC_URL is the fallback; the public node only when neither is set
    rpcUrl: heliusKey ? heliusUrl(heliusKey) : rpcEnv || PUBLIC_RPC,
    rpcConfigured: !!(heliusKey || rpcEnv),
    seed: env(e, 'MASTER_SEED'),
    cronSecret: env(e, 'CRON_SECRET'),
    mint: mint && BASE58_32.test(mint) ? mint : null,
    jupBase: JUP_BASE,
    jupApiKey: env(e, 'JUP_API_KEY'),
    budgetMs: CRANK_BUDGET_MS,
  };
}

/** Values that must never show up in an answer or a log line. */
export const secretsOf = (cfg) => [cfg.seed, cfg.cronSecret, cfg.rpcUrl, cfg.jupApiKey].filter(Boolean);
