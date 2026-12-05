// The index: which quantum coins are in it this hour, and how much of each.
//
//   1. find      search Jupiter's token list for every lane term, keep coins whose name or symbol
//                is quantum (LANE_RE), one row per mint; tokenized stocks are never in it
//   2. filter    a coin is out when it has fewer than 500 holders, thin liquidity, too little
//                ORGANIC volume (Jupiter splits 24h volume into organic and the rest, so wash-traded
//                coins with fake millions in volume drop out), its mint or freeze authority is still
//                on, its top holders own more than 50%, or it is under 2 hours old
//   3. rank      by organic 24h volume, the top 8 are the index
//   4. weigh     weight ~ sqrt(organic 24h volume), no coin above 25%
//
// Pure: `fetchImpl` and `now` are passed in, so the same code runs in a Vercel function and is tested
// with recorded answers. Nothing here signs or sends anything.

import {
  INDEX_SIZE,
  JUP_SEARCH,
  LANE_RE,
  MAX_TOP_HOLDERS_PCT,
  MAX_WEIGHT,
  MIN_AGE_HOURS,
  MIN_HOLDERS,
  MIN_LIQ_USD,
  MIN_ORGANIC_SHARE,
  MIN_ORGANIC_VOL24_USD,
  NOT_COINS_RE,
  REBALANCE_MS,
  SEARCH_GAP_MS,
  SEARCH_TERMS,
} from './constants.js';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const usd = (v) => '$' + Math.round(v).toLocaleString('en-US');

/** One Jupiter token -> the row we keep, or null when it is not a quantum coin. */
export function rowOf(t, now) {
  if (!t || typeof t.id !== 'string' || !t.id) return null;
  const name = String(t.name || '').trim();
  const symbol = String(t.symbol || '').trim();
  if (!LANE_RE.test(name) && !LANE_RE.test(symbol)) return null;
  if (NOT_COINS_RE.test(name) || NOT_COINS_RE.test(symbol)) return null;
  const s = t.stats24h || {};
  const h1 = t.stats1h || {};
  const vol = num(s.buyVolume) + num(s.sellVolume);
  const organic = num(s.buyOrganicVolume) + num(s.sellOrganicVolume);
  const created = Date.parse(t.createdAt || (t.firstPool && t.firstPool.createdAt) || '');
  const audit = t.audit || {};
  return {
    mint: t.id,
    symbol,
    name,
    image: typeof t.icon === 'string' && /^https:\/\//.test(t.icon) ? t.icon : null,
    decimals: num(t.decimals),
    token_program: t.tokenProgram || null,
    launchpad: t.launchpad || null,
    url: `https://dexscreener.com/solana/${t.id}`,
    price_usd: num(t.usdPrice),
    mcap_usd: num(t.mcap || t.fdv),
    liq_usd: num(t.liquidity),
    holders: num(t.holderCount),
    vol24_usd: vol,
    organic24_usd: organic,
    organic_share: vol > 0 ? organic / vol : 0,
    change24_pct: Number.isFinite(Number(s.priceChange)) ? Number(s.priceChange) : null,
    change1_pct: Number.isFinite(Number(h1.priceChange)) ? Number(h1.priceChange) : null,
    traders24: num(s.numTraders),
    mint_off: audit.mintAuthorityDisabled === true,
    freeze_off: audit.freezeAuthorityDisabled === true,
    top_holders_pct: Number.isFinite(Number(audit.topHoldersPercentage)) ? Number(audit.topHoldersPercentage) : null,
    age_h: Number.isFinite(created) ? (now - created) / 3_600_000 : null,
  };
}

/** Why a coin is not in the index, or null when it qualifies. Plain words: they go on the page. */
export function rejectReason(r) {
  if (r.holders < MIN_HOLDERS) return `${r.holders.toLocaleString('en-US')} holders (needs ${MIN_HOLDERS.toLocaleString('en-US')})`;
  if (r.liq_usd < MIN_LIQ_USD) return `liquidity ${usd(r.liq_usd)} (needs ${usd(MIN_LIQ_USD)})`;
  if (r.vol24_usd > 0 && r.organic_share < MIN_ORGANIC_SHARE)
    return `bot volume: ${usd(r.vol24_usd)} traded, ${usd(r.organic24_usd)} of it real`;
  if (r.organic24_usd < MIN_ORGANIC_VOL24_USD) return `real volume ${usd(r.organic24_usd)} (needs ${usd(MIN_ORGANIC_VOL24_USD)})`;
  if (!r.mint_off) return 'mint authority still on';
  if (!r.freeze_off) return 'freeze authority still on';
  if (r.top_holders_pct !== null && r.top_holders_pct > MAX_TOP_HOLDERS_PCT) return `top holders own ${Math.round(r.top_holders_pct)}% (max ${MAX_TOP_HOLDERS_PCT}%)`;
  if (r.age_h !== null && r.age_h < MIN_AGE_HOURS)
    return `${r.age_h < 1 ? Math.max(0, Math.round(r.age_h * 60)) + ' minutes' : r.age_h.toFixed(1) + ' hours'} old (needs ${MIN_AGE_HOURS} hours)`;
  return null;
}

/** sqrt(organic volume) weights, capped at MAX_WEIGHT (or 1/n when there are few), summing to 1. */
export function weigh(rows) {
  if (!rows.length) return [];
  const raw = rows.map((r) => Math.sqrt(Math.max(0, r.organic24_usd)));
  const total = raw.reduce((a, b) => a + b, 0);
  let w = total > 0 ? raw.map((x) => x / total) : rows.map(() => 1 / rows.length);
  const cap = Math.max(MAX_WEIGHT, 1 / rows.length);
  for (let k = 0; k < 20; k++) {
    const over = w.map((x) => x > cap + 1e-12);
    if (!over.some(Boolean)) break;
    const excess = w.reduce((a, x, i) => a + (over[i] ? x - cap : 0), 0);
    const freeSum = w.reduce((a, x, i) => a + (over[i] ? 0 : x), 0);
    w = w.map((x, i) => (over[i] ? cap : freeSum > 0 ? x + (excess * x) / freeSum : x));
  }
  const s = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / s);
}

/**
 * Every token Jupiter finds for the lane terms. The keyless API rate-limits bursts, so this asks one
 * term at a time with a gap and retries a 429 once. `apiKey` (JUP_API_KEY) lifts the limit.
 */
export async function searchLane({ apiKey = null, fetchImpl = globalThis.fetch, terms = SEARCH_TERMS, timeoutMs = 7000, gapMs = SEARCH_GAP_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const one = async (q) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const headers = { Accept: 'application/json' };
        if (apiKey) headers['x-api-key'] = apiKey;
        const base = apiKey ? JUP_SEARCH.replace('lite-api.jup.ag', 'api.jup.ag') : JUP_SEARCH;
        const res = await fetchImpl(base + encodeURIComponent(q), { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 429 && attempt === 0) {
          await sleep(1200);
          continue;
        }
        if (!res.ok) return { ok: false, tokens: [] };
        const j = await res.json();
        return { ok: true, tokens: Array.isArray(j) ? j : [] };
      } catch {
        return { ok: false, tokens: [] };
      }
    }
    return { ok: false, tokens: [] };
  };
  const all = [];
  for (let i = 0; i < terms.length; i++) {
    all.push(await one(terms[i]));
    if (i + 1 < terms.length && gapMs > 0) await sleep(gapMs);
  }
  return { tokens: all.flatMap((x) => x.tokens), searched: all.filter((x) => x.ok).length, terms: terms.length };
}

/** Tokens -> the index for this hour. */
export function composeIndex(tokens, now, { exclude = [] } = {}) {
  const skip = new Set(exclude.filter(Boolean));
  const byMint = new Map();
  for (const t of tokens) {
    const r = rowOf(t, now);
    if (r && !skip.has(r.mint) && !byMint.has(r.mint)) byMint.set(r.mint, r);
  }
  const all = [...byMint.values()].sort((a, b) => b.organic24_usd - a.organic24_usd || b.vol24_usd - a.vol24_usd);
  const ok = [];
  const out = [];
  for (const r of all) {
    const why = rejectReason(r);
    if (why) out.push({ ...r, reason: why });
    else ok.push(r);
  }
  const members = ok.slice(0, INDEX_SIZE);
  const weights = weigh(members);
  const epoch = Math.floor(now / REBALANCE_MS);
  // the page lists the loudest coins that did not make it: sort the rejects by total volume
  const filtered = [...out].sort((a, b) => b.vol24_usd - a.vol24_usd).slice(0, 24);
  return {
    members: members.map((r, i) => ({ ...r, weight: weights[i] })),
    filtered,
    waiting: ok.slice(INDEX_SIZE, INDEX_SIZE + 6).map((r) => ({ mint: r.mint, symbol: r.symbol, name: r.name, organic24_usd: r.organic24_usd, url: r.url, image: r.image })),
    seen: all.length,
    // the whole lane in one line: how much traded, how much of it was real
    lane_vol24_usd: Math.round(all.reduce((a, r) => a + r.vol24_usd, 0)),
    lane_organic24_usd: Math.round(all.reduce((a, r) => a + r.organic24_usd, 0)),
    kicked: out.length,
    epoch,
    computed_at: Math.floor(now / 1000),
    next_rebalance_at: Math.floor(((epoch + 1) * REBALANCE_MS) / 1000),
    rules: {
      size: INDEX_SIZE,
      min_holders: MIN_HOLDERS,
      min_liq_usd: MIN_LIQ_USD,
      min_organic_vol24_usd: MIN_ORGANIC_VOL24_USD,
      min_organic_share: MIN_ORGANIC_SHARE,
      max_top_holders_pct: MAX_TOP_HOLDERS_PCT,
      min_age_hours: MIN_AGE_HOURS,
      max_weight: MAX_WEIGHT,
      weighting: 'sqrt(organic 24h volume)',
      source: 'Jupiter token search',
    },
  };
}

// ---- one answer per hour (per instance); the CDN caches it until the next hour -------------
let cached = null; // { epoch, value }
let inFlight = null;

export async function hourlyIndex({ fetchImpl = globalThis.fetch, now = Date.now(), apiKey = null, exclude = [], sleep } = {}) {
  const epoch = Math.floor(now / REBALANCE_MS);
  if (cached && cached.epoch === epoch) return cached.value;
  if (!inFlight) {
    inFlight = (async () => {
      const found = await searchLane({ fetchImpl, apiKey, ...(sleep ? { sleep } : {}) });
      const value = { ok: found.searched > 0, ...composeIndex(found.tokens, now, { exclude }), searched: found.searched, terms: found.terms };
      if (value.ok && value.members.length) cached = { epoch, value };
      return value;
    })().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

export const clearIndexCache = () => {
  cached = null;
  inFlight = null;
};
