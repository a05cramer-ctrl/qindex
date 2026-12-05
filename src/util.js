// Small things shared by the crank, the stats and the handlers.

/** A short, safe description of an error: no stack, no URLs, none of the configured secrets. */
export function brief(err, secrets = []) {
  let text = err && err.message ? `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message}` : String(err);
  text = scrub(text, secrets);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export function scrub(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  return out
    .replace(/https?:\/\/[^\s"']+/gi, '[url]')
    .replace(/api-key=[^\s&"']+/gi, 'api-key=[redacted]');
}

export const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Lamports (BigInt) as a SOL number. */
export const solNumber = (lamports) => Number(BigInt(lamports)) / 1e9;

/** Raw token units (BigInt) as a UI number with `decimals`. */
export function uiAmount(raw, decimals) {
  const r = BigInt(raw);
  const d = 10n ** BigInt(decimals);
  return Number(r / d) + Number(r % d) / Number(d);
}

export const round = (n, places = 2) => (n === null || n === undefined ? null : Math.round(n * 10 ** places) / 10 ** places);
