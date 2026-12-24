/**
 * Manual buy price freshness guard (GB-9).
 *
 * Incident 2026-12-24 02:42:16 Kuwait: a Grok manual KEKIUS buy filled at 0.00010358 while the
 * pool really traded at ~0.0000981 (price ~40 s old, ~5.5% too high). The entry and its -7% stop
 * were computed from that stale price.
 *
 * Rules for POST /api/grok/buy:
 *  - the fill price must be a DexScreener price fetched for this exact pair at buy time, <= 20 s old;
 *  - if the caller sends the price it decided on (expectedPrice), the fresh price must be within 3%;
 *  - otherwise the engine's last confirmed price of this pair, if confirmed within the last 60 s,
 *    is used as the reference and must be within 3% (catches a lagging quote);
 *  - no fresh price => reject, fill nothing.
 */

export const BUY_PRICE_MAX_AGE_MS = 20_000;
export const BUY_MAX_DEV = 0.03;
export const BUY_REF_MAX_AGE_MS = 60_000;

export interface BuyPriceInput {
  pair: string;
  fresh: { pair: string; price: number; at: number; source: string } | null;
  expectedPrice?: number | null;
  confirmed?: { pair: string; price: number; at: number } | null;
  now: number;
}

export interface BuyPriceVerdict {
  ok: boolean;
  status: number;
  error?: string;
  priceAgeMs?: number;
  reference?: { kind: "expectedPrice" | "lastConfirmed"; price: number; deviationPct: number } | null;
}

export function checkBuyPrice(i: BuyPriceInput): BuyPriceVerdict {
  const f = i.fresh;
  if (!f || !(f.price > 0) || !Number.isFinite(f.price)) {
    return { ok: false, status: 503, error: "no fresh DexScreener price for this pair; buy refused, nothing filled" };
  }
  if (f.pair !== i.pair) {
    return { ok: false, status: 503, error: "fresh price belongs to another pair (" + f.pair + "); buy refused, nothing filled" };
  }
  const age = i.now - f.at;
  if (!(age >= -5_000) || age > BUY_PRICE_MAX_AGE_MS) {
    return { ok: false, status: 503, error: "price for this pair is stale (" + Math.round(age / 1000) + "s old, max 20s); buy refused, nothing filled", priceAgeMs: age };
  }
  let ref: BuyPriceVerdict["reference"] = null;
  if (i.expectedPrice != null && i.expectedPrice > 0) {
    ref = { kind: "expectedPrice", price: i.expectedPrice, deviationPct: 0 };
  } else if (i.confirmed && i.confirmed.pair === i.pair && i.confirmed.price > 0 && i.now - i.confirmed.at <= BUY_REF_MAX_AGE_MS) {
    ref = { kind: "lastConfirmed", price: i.confirmed.price, deviationPct: 0 };
  }
  if (ref) {
    const dev = Math.abs(f.price / ref.price - 1);
    ref.deviationPct = Math.round(dev * 10000) / 100;
    if (dev > BUY_MAX_DEV) {
      return {
        ok: false,
        status: 409,
        error:
          "fresh price " + f.price + " is " + ref.deviationPct + "% off the " +
          (ref.kind === "expectedPrice" ? "expected price " : "last confirmed price of this pair ") + ref.price +
          " (max 3%); buy refused, nothing filled",
        priceAgeMs: age,
        reference: ref,
      };
    }
  }
  return { ok: true, status: 200, priceAgeMs: age, reference: ref };
}
