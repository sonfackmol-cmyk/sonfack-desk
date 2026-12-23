/**
 * Price sanity guard (GB-7).
 *
 * Incident 2026-12-23 13:33:08 Kuwait: a Grok manual ROBO position was closed by the safety
 * take-profit at 0.00313217 while ROBO really traded at ~0.000213. The price came from the pair
 * the scanner was analysing just before the manual buy (PENGU/SOL ~0.00317): an async pool-trade
 * poll started for PENGU finished after the buy switched the active pair to ROBO and wrote
 * PENGU's trade price into the live price.
 *
 * Rules:
 *  - a price fetched for pair X may only be applied while pair X is still the active pair;
 *  - a tick that deviates by more than 25% from the last validated DexScreener price of the same
 *    pair, seen within the last few seconds, is rejected;
 *  - on-chain (RPC) candles whose last close disagrees with DexScreener by more than 25% are ignored.
 */

export const PRICE_GUARD_MAX_DEV = 0.25;
/** A DexScreener reference older than this no longer vetoes a tick (it may be genuinely stale). */
export const PRICE_GUARD_REF_MAX_AGE_MS = 15_000;
/** Safety exits only use a live price confirmed within this window. */
export const PRICE_CONFIRMED_MAX_AGE_MS = 20_000;

export interface PriceRef {
  pair: string;
  price: number;
  at: number;
}

export function deviation(price: number, ref: number): number {
  if (!(price > 0) || !(ref > 0)) return Number.POSITIVE_INFINITY;
  return Math.abs(price / ref - 1);
}

/** True when the async result belongs to the pair that is still active. */
export function samePair(fetchedPair: string | null | undefined, activePair: string | null | undefined): boolean {
  return Boolean(fetchedPair) && fetchedPair === activePair;
}

/**
 * Decide whether a tick for 'pair' may be used.
 * Rejected when a fresh validated DexScreener price of the same pair exists and the tick
 * deviates from it by more than 25%.
 */
export function checkTick(
  pair: string,
  price: number,
  ref: PriceRef | null,
  now: number,
  maxDev = PRICE_GUARD_MAX_DEV,
  refMaxAgeMs = PRICE_GUARD_REF_MAX_AGE_MS,
): { ok: boolean; reason?: string } {
  if (!(price > 0) || !Number.isFinite(price)) return { ok: false, reason: "non-positive price" };
  if (!ref || ref.pair !== pair || !(ref.price > 0)) return { ok: true };
  if (now - ref.at > refMaxAgeMs) return { ok: true };
  const dev = deviation(price, ref.price);
  if (dev > maxDev) {
    return { ok: false, reason: "deviates " + (dev * 100).toFixed(1) + "% from DexScreener " + ref.price };
  }
  return { ok: true };
}

/** True when the latest close of a candle series disagrees with the DexScreener price by > 25%. */
export function candlesDisagreeWithDex(
  candles: Array<{ c: number }>,
  dexPrice: number,
  maxDev = PRICE_GUARD_MAX_DEV,
): boolean {
  if (!candles.length || !(dexPrice > 0)) return false;
  const last = candles[candles.length - 1]?.c ?? 0;
  if (!(last > 0)) return true;
  return deviation(last, dexPrice) > maxDev;
}
