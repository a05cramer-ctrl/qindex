// Every number QUANTUM INDEX runs on, in one place. Lamports and token units are BigInt.

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';

// ---- fees ------------------------------------------------------------------------------------
export const FEES_LABEL = 'qindex:fees'; // fee wallet = ed25519 from sha256(MASTER_SEED || label)
export const FEE_BPS = 50; // 0.5% of every basket buy, sell and rebalance, paid in SOL
export const FREE_THRESHOLD_UI = 1_000_000; // $QINDEX held for fee-free trades (front-end rule)

// ---- the crank -------------------------------------------------------------------------------
export const CRANK_CRON = '17 * * * *';
export const CRANK_BUDGET_MS = 50_000; // vercel.json gives the crank 60 s
export const FEE_RESERVE_LAMPORTS = 10_000_000n; // 0.01 SOL always stays in the fee wallet
export const MIN_BUY_LAMPORTS = 1_000_000n; // buy $QINDEX only with at least 0.001 SOL above the reserve
export const MIN_PAY_LAMPORTS = 200_000n; // the fee wallet needs this much to pay for any transaction
export const MIN_SELL_USD = 1; // a token fee is sold to SOL once it is worth more than $1
export const MAX_SELLS_PER_RUN = 6;
export const CLOSES_PER_TX = 8;
export const TX_WAIT_MS = 20_000;
export const SLIPPAGE_BPS = 300;
export const MAX_SWAP_PRIORITY_LAMPORTS = 100_000;
export const PRIORITY_MICROLAMPORTS = 20_000;

// ---- stats -----------------------------------------------------------------------------------
export const STATS_CACHE_MS = 60_000;
export const HISTORY_PAGE = 1_000;
export const HISTORY_MAX_NEW_TX = 600; // transactions of the fee wallet parsed per refresh (the rest next time)
export const TX_PER_BATCH = 50;
export const PRICE_IDS_PER_CALL = 50;

// ---- the RPC proxy ---------------------------------------------------------------------------
export const RPC_MAX_BATCH = 20;
export const RPC_MAX_BODY = 64 * 1024;
export const RPC_RATE_WINDOW_MS = 60_000;
export const RPC_RATE_MAX = 300; // JSON-RPC calls per IP per minute (a batch counts each call)
export const RPC_MAX_KEYS = 100; // getMultipleAccounts

export const PUBLIC_RPC = 'https://solana-rpc.publicnode.com';
export const JUP_BASE = 'https://lite-api.jup.ag';

// ---- the index -------------------------------------------------------------------------------
// Jupiter's token search (keyless): holders, liquidity, audit, and 24h volume split into organic
// and the rest, so wash-traded coins fall out on their own.
export const JUP_SEARCH = 'https://lite-api.jup.ag/tokens/v2/search?query=';
// The keyless API allows a few calls per ~10 s, so the search is 8 terms, one at a time.
export const SEARCH_TERMS = ['quantum', 'quantum inu', 'quantum cat', 'quantum bitcoin', 'QRL', 'post-quantum', 'qubit', 'quantum pepe'];
export const SEARCH_GAP_MS = 1_800;
// a coin only counts when its name or symbol is quantum
export const LANE_RE = /quantum|qubit|qbit|\bqrl\b|post[- ]?quantum|\bpqc\b|schr[oö]dinger|falcon[- ]?512|\bshor\b|entangl|superposition|q[- ]?day|\blattice\b/i;
// tokenized stocks and securities are never in it
export const NOT_COINS_RE = /xstock|securities|\bstock\b|backpack/i;
export const INDEX_SIZE = 8; // the top 8 by organic 24h volume make the index
export const MIN_HOLDERS = 500;
export const MIN_LIQ_USD = 10_000;
export const MIN_ORGANIC_VOL24_USD = 5_000;
export const MIN_ORGANIC_SHARE = 0.01; // at least 1% of the 24h volume is organic, or the volume is bots
export const MAX_TOP_HOLDERS_PCT = 50;
export const MIN_AGE_HOURS = 2;
export const MAX_WEIGHT = 0.25;
export const REBALANCE_MS = 3_600_000; // the index is recomputed at the top of every hour
