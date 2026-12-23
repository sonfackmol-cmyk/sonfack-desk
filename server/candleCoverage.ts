/**
 * Candle coverage helpers (GB-8).
 *
 * The Grok trading routine reads /api/grok/market and needs >= 20 fresh real 1-minute candles for
 * pairs that pass its hard filters (liquidity >= $40k, pair age >= 60 min, 1h volume >= $20k).
 * These pure helpers decide which pairs get the fetch/warm/sampling budget first and which
 * already-cached real series (GeckoTerminal cache, on-chain RPC cache, DexScreener-sampled bars)
 * is returned for a pair. They never create candles: every returned series is one of the inputs.
 */
import { candlesDisagreeWithDex } from "./priceGuard.ts";
import type { OhlcvCandle } from "./market.ts";

export const HARD_MIN_LIQUIDITY_USD = 40_000;
export const HARD_MIN_PAIR_AGE_MIN = 60;
export const HARD_MIN_VOLUME_H1 = 20_000;

/** Same freshness rule as the Grok market response: newest candle no older than 3 min (+1 min tolerance). */
export const CANDLE_MAX_AGE_MS = 180_000 + 60_000;

export interface FilterInput {
  liquidityUsd: number;
  pairAgeMinutes: number | null | undefined;
  volumeH1: number;
}

export function passesTradingHardFilters(p: FilterInput): boolean {
  return (
    (p.liquidityUsd ?? 0) >= HARD_MIN_LIQUIDITY_USD &&
    (p.pairAgeMinutes ?? 0) >= HARD_MIN_PAIR_AGE_MIN &&
    (p.volumeH1 ?? 0) >= HARD_MIN_VOLUME_H1
  );
}

export interface RankInput extends FilterInput {
  pairAddress: string;
}

/**
 * Order: the open position's pair first, then pairs passing the trading hard filters (by 1h volume),
 * then every other pair in its original order. Duplicates are removed.
 */
export function rankCandlePriority<T extends RankInput>(pairs: T[], positionPair = ""): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  const push = (p: T) => {
    if (seen.has(p.pairAddress)) return;
    seen.add(p.pairAddress);
    out.push(p);
  };
  if (positionPair) for (const p of pairs) if (p.pairAddress === positionPair) push(p);
  for (const p of pairs.filter(passesTradingHardFilters).sort((a, b) => b.volumeH1 - a.volumeH1)) push(p);
  for (const p of pairs) push(p);
  return out;
}

export interface CandleSeries {
  candles: OhlcvCandle[];
  src: string;
  fetchedAt: number | null;
}

export function seriesFresh(s: OhlcvCandle[], now: number, maxAgeMs = CANDLE_MAX_AGE_MS): boolean {
  return s.length > 0 && now - s[s.length - 1].t <= maxAgeMs;
}

/**
 * Pick the best real series for a pair from what is already cached.
 *  - 'base' is the historical series (GeckoTerminal or on-chain RPC); on-chain series that disagree
 *    with the DexScreener price by >25% are rejected (same price guard as before).
 *  - sampled DexScreener bars extend the base after its last minute, or replace it when they hold
 *    more minutes (a short on-chain series that ends now cannot be extended forward).
 *  - a sampled-only series must pass the same >25% check against DexScreener.
 *  - the result must be fresh (newest candle <= 4 min old).
 */
export function pickCachedCandles(
  base: CandleSeries | null,
  sampled: OhlcvCandle[],
  sampledAt: number | null,
  dexPrice: number,
  now: number,
): CandleSeries | null {
  let cs: OhlcvCandle[] = [];
  let src = "";
  let fetchedAt: number | null = null;
  if (base && base.candles.length > 0) {
    const guarded = base.src === "solana-rpc" && candlesDisagreeWithDex(base.candles, dexPrice);
    if (!guarded) {
      cs = base.candles;
      src = base.src;
      fetchedAt = base.fetchedAt;
    }
  }
  if (sampled.length > 0) {
    if (cs.length === 0) {
      if (!candlesDisagreeWithDex(sampled, dexPrice)) {
        cs = sampled;
        src = "dexscreener-sampled";
        fetchedAt = sampledAt;
      }
    } else {
      const lastT = cs[cs.length - 1].t;
      const extra = sampled.filter((k) => k.t > lastT);
      const merged = extra.length > 0 ? [...cs, ...extra] : cs;
      if (sampled.length > merged.length && !candlesDisagreeWithDex(sampled, dexPrice)) {
        cs = sampled;
        src = "dexscreener-sampled";
        fetchedAt = sampledAt;
      } else {
        cs = merged;
      }
    }
  }
  if (!seriesFresh(cs, now)) return null;
  return { candles: cs, src, fetchedAt };
}
