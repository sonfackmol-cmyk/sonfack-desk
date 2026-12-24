import type { InstrumentSpec, LiveTick, TradeDirection } from "./scalperTypes.ts";

export const INSTRUMENTS: InstrumentSpec[] = [
  {
    symbol: "XAUUSD",
    label: "Or / USD",
    category: "metal",
    color: "#ffd166",
    decimals: 2,
    tvSymbol: "OANDA:XAUUSD",
    swissquotePair: "XAU/USD",
    lotSize: 0.01,
    usdPerPointAtLot: 1.0, // 0.01 lot = 1 oz -> $1 per $1 move
    quoteCurrency: "USD",
    minSpread: 0.20,
    maxSpreadUsd: 0.55,
    leverage: 200,
    sourceLabel: "OANDA (TV WS) + Swissquote BBO",
  },
  {
    symbol: "NAS100",
    label: "Nasdaq 100",
    category: "index",
    color: "#43f0ff",
    decimals: 1,
    tvSymbol: "PEPPERSTONE:NAS100",
    tvFallback: "OANDA:NAS100USD",
    lotSize: 0.10,
    usdPerPointAtLot: 0.10, // 0.10 CFD -> $0.10 per 1 pt
    quoteCurrency: "USD",
    minSpread: 1.0,
    maxSpreadUsd: 0.50,
    leverage: 200,
    sourceLabel: "Pepperstone / OANDA (TV WS)",
  },
  {
    symbol: "US30",
    label: "Dow Jones 30",
    category: "index",
    color: "#8ab8ff",
    decimals: 1,
    tvSymbol: "PEPPERSTONE:US30",
    tvFallback: "OANDA:US30USD",
    lotSize: 0.10,
    usdPerPointAtLot: 0.10, // 0.10 CFD -> $0.10 per 1 pt
    quoteCurrency: "USD",
    minSpread: 2.0,
    maxSpreadUsd: 0.55,
    leverage: 200,
    sourceLabel: "Pepperstone / OANDA (TV WS)",
  },
  {
    symbol: "SPX500",
    label: "S&P 500",
    category: "index",
    color: "#b88cff",
    decimals: 1,
    tvSymbol: "PEPPERSTONE:US500",
    tvFallback: "OANDA:SPX500USD",
    lotSize: 0.50,
    usdPerPointAtLot: 0.50, // 0.50 CFD -> $0.50 per 1 pt
    quoteCurrency: "USD",
    minSpread: 0.4,
    maxSpreadUsd: 0.50,
    leverage: 200,
    sourceLabel: "Pepperstone / OANDA (TV WS)",
  },
  {
    symbol: "GER40",
    label: "DAX 40",
    category: "index",
    color: "#ffa654",
    decimals: 1,
    tvSymbol: "PEPPERSTONE:GER40",
    tvFallback: "OANDA:DE30EUR",
    lotSize: 0.10,
    usdPerPointAtLot: 0.10, // 0.10 EUR per pt, converted via EURUSD
    quoteCurrency: "EUR",
    minSpread: 2.0,
    maxSpreadUsd: 0.55,
    leverage: 200,
    sourceLabel: "Pepperstone / OANDA (TV WS)",
  },
  {
    symbol: "EURUSD",
    label: "EUR / USD",
    category: "forex",
    color: "#3ef5a3",
    decimals: 5,
    tvSymbol: "OANDA:EURUSD",
    swissquotePair: "EUR/USD",
    lotSize: 0.10,
    usdPerPointAtLot: 10_000, // 0.10 lot = 10k units -> $1.00 per pip (0.0001)
    quoteCurrency: "USD",
    minSpread: 0.00004, // 0.4 pip floor
    maxSpreadUsd: 0.50,
    leverage: 500,
    sourceLabel: "OANDA (TV WS) + Swissquote BBO",
  },
  {
    symbol: "GBPUSD",
    label: "GBP / USD",
    category: "forex",
    color: "#ff6b81",
    decimals: 5,
    tvSymbol: "OANDA:GBPUSD",
    swissquotePair: "GBP/USD",
    lotSize: 0.10,
    usdPerPointAtLot: 10_000, // 0.10 lot = 10k units -> $1.00 per pip (0.0001)
    quoteCurrency: "USD",
    minSpread: 0.00005, // 0.5 pip floor
    maxSpreadUsd: 0.55,
    leverage: 500,
    sourceLabel: "OANDA (TV WS) + Swissquote BBO",
  },
  {
    symbol: "USDJPY",
    label: "USD / JPY",
    category: "forex",
    color: "#57d8ff",
    decimals: 3,
    tvSymbol: "OANDA:USDJPY",
    swissquotePair: "USD/JPY",
    lotSize: 0.10,
    usdPerPointAtLot: 10_000, // 10k JPY per 1.0 move, divided by USDJPY -> ~$0.62 per pip (0.01)
    quoteCurrency: "JPY",
    minSpread: 0.005, // 0.5 pip floor
    maxSpreadUsd: 0.45,
    leverage: 500,
    sourceLabel: "OANDA (TV WS) + Swissquote BBO",
  },
];

export const INSTRUMENT_MAP = new Map<string, InstrumentSpec>(
  INSTRUMENTS.map((i) => [i.symbol, i]),
);

/** Current date string YYYY-MM-DD in Asia/Kuwait (UTC+3). */
export function kuwaitDateStr(nowMs = Date.now()): string {
  const kwt = new Date(nowMs + 3 * 3600_000);
  return kwt.toISOString().slice(0, 10);
}

/** Current HH:MM:SS string in Asia/Kuwait (UTC+3). */
export function kuwaitTimeStr(nowMs = Date.now()): string {
  const kwt = new Date(nowMs + 3 * 3600_000);
  return kwt.toISOString().slice(11, 19);
}

/** Convert a quote-currency P&L or value per point to USD. */
export function usdPerPriceUnit(
  spec: InstrumentSpec,
  rates: { eurusd?: number; usdjpy?: number },
): number {
  if (spec.quoteCurrency === "USD") return spec.usdPerPointAtLot;
  if (spec.quoteCurrency === "EUR") return spec.usdPerPointAtLot * (rates.eurusd && rates.eurusd > 0.5 ? rates.eurusd : 1.07);
  if (spec.quoteCurrency === "JPY") return spec.usdPerPointAtLot / (rates.usdjpy && rates.usdjpy > 50 ? rates.usdjpy : 160);
  return spec.usdPerPointAtLot;
}

/** Compute realized/unrealized P&L in USD given entry & exit execution prices (already bid/ask). */
export function computePnlUsd(
  spec: InstrumentSpec,
  direction: TradeDirection,
  entryPrice: number,
  exitPrice: number,
  rates: { eurusd?: number; usdjpy?: number },
): number {
  const diff = direction === "BUY" ? exitPrice - entryPrice : entryPrice - exitPrice;
  const raw = diff * usdPerPriceUnit(spec, rates);
  return Math.round(raw * 100) / 100;
}

/** Required margin in USD for display. */
export function computeMarginUsd(
  spec: InstrumentSpec,
  price: number,
  rates: { eurusd?: number; usdjpy?: number },
): number {
  const notionalUsd = price * usdPerPriceUnit(spec, rates);
  return Math.round((notionalUsd / Math.max(1, spec.leverage)) * 100) / 100;
}

/** Apply conservative spread floor so broker spread is always realistically charged. */
export function normalizeBidAsk(spec: InstrumentSpec, rawBid: number, rawAsk: number, rawLp?: number): { bid: number; ask: number; mid: number; spread: number } | null {
  let bid = Number.isFinite(rawBid) && rawBid > 0 ? rawBid : 0;
  let ask = Number.isFinite(rawAsk) && rawAsk > 0 ? rawAsk : 0;
  const lp = rawLp && Number.isFinite(rawLp) && rawLp > 0 ? rawLp : 0;
  if (!(bid > 0) && !(ask > 0)) {
    if (!(lp > 0)) return null;
    bid = lp - spec.minSpread / 2;
    ask = lp + spec.minSpread / 2;
  } else if (!(bid > 0)) {
    bid = ask - spec.minSpread;
  } else if (!(ask > 0)) {
    ask = bid + spec.minSpread;
  }
  if (ask < bid) {
    const mid = (bid + ask) / 2;
    bid = mid - spec.minSpread / 2;
    ask = mid + spec.minSpread / 2;
  }
  const mid = (bid + ask) / 2;
  if (ask - bid < spec.minSpread) {
    bid = mid - spec.minSpread / 2;
    ask = mid + spec.minSpread / 2;
  }
  return { bid, ask, mid, spread: ask - bid };
}

/** Bad-tick sanity guard: rejects impossible spikes, inverted spreads, or cross-feed outliers. */
export const MAX_SINGLE_TICK_JUMP = 0.015; // 1.5% in < 10s
export const MAX_CROSS_FEED_DEV = 0.005;   // 0.5% disagreement vs secondary institutional feed
export const MAX_SPREAD_RATIO = 0.015;     // 1.5% of price

export function validateTick(
  spec: InstrumentSpec,
  candidate: { bid: number; ask: number; mid: number; ts: number },
  prev: LiveTick | null,
  nowMs = Date.now(),
): { ok: boolean; reason?: string } {
  if (!(candidate.mid > 0) || !Number.isFinite(candidate.mid) || !(candidate.bid > 0) || !(candidate.ask >= candidate.bid)) {
    return { ok: false, reason: "prix invalide ou négatif" };
  }
  if ((candidate.ask - candidate.bid) / candidate.mid > MAX_SPREAD_RATIO) {
    return { ok: false, reason: "spread aberrant (" + (((candidate.ask - candidate.bid) / candidate.mid) * 100).toFixed(2) + "%)" };
  }
  if (prev && prev.mid > 0 && nowMs - prev.receivedAt < 10_000) {
    const jump = Math.abs(candidate.mid / prev.mid - 1);
    if (jump > MAX_SINGLE_TICK_JUMP) {
      return { ok: false, reason: "saut suspect de " + (jump * 100).toFixed(2) + "% en <10s (" + prev.mid + " -> " + candidate.mid + ")" };
    }
  }
  if (prev?.secondaryMid && prev.secondaryAt && nowMs - prev.secondaryAt < 15_000) {
    const dev = Math.abs(candidate.mid / prev.secondaryMid - 1);
    if (dev > MAX_CROSS_FEED_DEV) {
      return { ok: false, reason: "écart " + (dev * 100).toFixed(2) + "% vs flux secondaire (" + prev.secondaryMid + ")" };
    }
  }
  return { ok: true };
}

/**
 * Check standard market hours (UTC) + live tick freshness.
 * Never trades a symbol with stale/frozen prices (catches weekends AND bank holidays like Dec 24 DAX).
 */
export function isMarketSessionOpen(spec: InstrumentSpec, nowMs = Date.now()): boolean {
  const d = new Date(nowMs);
  const day = d.getUTCDay(); // 0=Sun, 6=Sat
  const hour = d.getUTCHours();
  // Weekend closure for Forex, Metals, and Indices
  if (day === 6) return false;
  if (day === 5 && hour >= 22) return false;
  if (day === 0 && hour < 22) return false;
  // Daily maintenance break 21:00-22:00 UTC for metals/indices
  if ((spec.category === "metal" || spec.category === "index") && hour === 21) return false;
  return true;
}

export const TICK_FRESH_MAX_AGE_MS = 20_000;
export const TICK_MOVE_MAX_IDLE_MS = 90_000;

export function isTickFreshForTrading(spec: InstrumentSpec, tick: LiveTick | null, nowMs = Date.now()): { open: boolean; reason?: string } {
  if (!isMarketSessionOpen(spec, nowMs)) return { open: false, reason: "hors horaires marché" };
  if (!tick) return { open: false, reason: "aucun flux reçu" };
  const age = nowMs - tick.ts;
  if (age > TICK_FRESH_MAX_AGE_MS) return { open: false, reason: "prix figé (" + Math.round(age / 1000) + "s)" };
  if (nowMs - tick.receivedAt > TICK_FRESH_MAX_AGE_MS) return { open: false, reason: "flux interrompu" };
  if (nowMs - tick.lastMoveAt > TICK_MOVE_MAX_IDLE_MS) return { open: false, reason: "marché immobile" };
  return { open: true };
}
