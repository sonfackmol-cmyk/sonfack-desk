import { computeAtr, computeEma } from "./scalperStrategy.ts";
import type { ScalpCandle, TradeDirection } from "./scalperTypes.ts";

/**
 * RANGE-ONLY scalping (Mol, 2026-12-24): trade only symbols oscillating sideways inside a range.
 * The range top is the highest candle and the bottom the lowest candle since the range started.
 */

export const RANGE_MIN_BARS = 20;
export const RANGE_MAX_BARS = 60;
export const RANGE_ZONE_FRAC = 0.2; // top / bottom 20% zones
export const RANGE_MIN_TOUCHES = 2; // each edge touched at least twice (separate visits)
export const RANGE_MAX_EFFICIENCY = 0.35; // Kaufman efficiency ratio (ADX-style trend measure)
export const RANGE_MAX_DRIFT = 0.5; // |close_end - close_start| / width
export const RANGE_MAX_EMA_SLOPE = 0.3; // |EMA20 change over 10 bars| / width
export const RANGE_BREAK_ATR = 0.25; // breakout buffer = max(0.25*ATR, spread, 3% width)
export const RANGE_BREAK_WIDTH_FRAC = 0.03;
export const RANGE_SL_ATR = 0.3; // stop buffer beyond edge = max(0.3*ATR, spread) + spread
export const RANGE_SPREAD_MAX_FRAC = 0.15; // spread <= 15% of distance entry -> target
export const RANGE_TARGET_USD = 1.75;
export const RANGE_TARGET_MIN_USD = 1.5;
export const RANGE_TARGET_MAX_USD = 2.0;
export const RANGE_MAX_STOP_USD = 4.0;
export const RANGE_MAX_HOLD_SEC = 300; // time exit 5 min (range rotations take longer than momentum scalps)
export const RANGE_MAX_LOT_MULT = 10;
export const RANGE_MIN_LOT_MULT = 0.25;

export interface DetectedRange {
  rangeStart: number; // ms of first candle of the range
  top: number;
  bottom: number;
  mid: number;
  width: number;
  bars: number;
  topTouches: number;
  bottomTouches: number;
  efficiency: number;
  drift: number;
  emaSlope: number;
  atr: number;
  lastBarTime: number;
}

export interface RangeAssessment {
  state: "RANGE" | "TREND" | "BREAKOUT" | "NODATA";
  range: DetectedRange | null;
  reason: string;
  brokenAt?: number;
}

/** Closed candles only: drop the candle of the current minute. */
export function closedCandles(candles: ScalpCandle[], nowMs: number): ScalpCandle[] {
  const cur = Math.floor(nowMs / 60_000) * 60_000;
  return candles.filter((c) => c.t < cur);
}

export function aggregate5m(c1: ScalpCandle[]): ScalpCandle[] {
  const out: ScalpCandle[] = [];
  for (const c of c1) {
    const t = Math.floor(c.t / 300_000) * 300_000;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, c.h);
      last.l = Math.min(last.l, c.l);
      last.c = c.c;
      last.v += c.v;
    } else out.push({ t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
  }
  return out;
}

export function efficiencyRatio(closes: number[]): number {
  if (closes.length < 3) return 1;
  let path = 0;
  for (let i = 1; i < closes.length; i += 1) path += Math.abs(closes[i] - closes[i - 1]);
  if (path <= 0) return 0;
  return Math.abs(closes[closes.length - 1] - closes[0]) / path;
}

/** Count separate visits into a zone (consecutive candles in the zone count as one touch). */
export function countTouches(bars: ScalpCandle[], level: number, side: "top" | "bottom"): number {
  let n = 0;
  let inside = false;
  for (const c of bars) {
    const hit = side === "top" ? c.h >= level : c.l <= level;
    if (hit && !inside) n += 1;
    inside = hit;
  }
  return n;
}

export function breakoutBuffer(atr: number, spread: number, width: number): number {
  return Math.max(RANGE_BREAK_ATR * atr, spread, RANGE_BREAK_WIDTH_FRAC * width);
}

function windowRange(win: ScalpCandle[]): { ok: boolean; r?: Omit<DetectedRange, "rangeStart">; why?: string } {
  const top = Math.max(...win.map((c) => c.h));
  const bottom = Math.min(...win.map((c) => c.l));
  const width = top - bottom;
  if (!(width > 0)) return { ok: false, why: "largeur nulle" };
  const closes = win.map((c) => c.c);
  const topTouches = countTouches(win, top - RANGE_ZONE_FRAC * width, "top");
  const bottomTouches = countTouches(win, bottom + RANGE_ZONE_FRAC * width, "bottom");
  const er = efficiencyRatio(closes);
  const drift = Math.abs(closes[closes.length - 1] - closes[0]) / width;
  const ema = computeEma(closes, 20);
  const emaSlope = Math.abs(ema[ema.length - 1] - ema[Math.max(0, ema.length - 11)]) / width;
  const atr = computeAtr(win, 14);
  const r = {
    top, bottom, mid: (top + bottom) / 2, width, bars: win.length, topTouches, bottomTouches,
    efficiency: er, drift, emaSlope, atr, lastBarTime: win[win.length - 1].t,
  };
  if (topTouches < RANGE_MIN_TOUCHES || bottomTouches < RANGE_MIN_TOUCHES) return { ok: false, r, why: "pas assez de va-et-vient" };
  if (er > RANGE_MAX_EFFICIENCY) return { ok: false, r, why: "tendance (efficacité " + er.toFixed(2) + ")" };
  if (drift > RANGE_MAX_DRIFT) return { ok: false, r, why: "dérive nette trop forte" };
  if (emaSlope > RANGE_MAX_EMA_SLOPE) return { ok: false, r, why: "pente EMA marquée" };
  return { ok: true, r };
}

/**
 * Detect a range on closed 1m candles.
 * - blockedAfter: after a breakout, only ranges that STARTED after the breakout count.
 * - active: previously detected range for this symbol; if a later closed candle closed beyond
 *   its edge + buffer, the range is invalidated (CASSURE) unless a new range formed after it.
 */
export function assessRange(
  closed: ScalpCandle[],
  opts: { blockedAfter?: number | null; active?: DetectedRange | null; spread?: number } = {},
): RangeAssessment {
  if (closed.length < RANGE_MIN_BARS) return { state: "NODATA", range: null, reason: "historique 1m insuffisant (" + closed.length + "/" + RANGE_MIN_BARS + ")" };
  const spread = opts.spread ?? 0;

  // 1) Invalidate the previously tracked range on a closed candle beyond its edge + buffer.
  let brokenAt = opts.blockedAfter ?? null;
  const active = opts.active ?? null;
  if (active) {
    const buf = breakoutBuffer(active.atr, spread, active.width);
    for (const c of closed) {
      if (c.t <= active.lastBarTime) continue;
      if (c.c > active.top + buf || c.c < active.bottom - buf) brokenAt = Math.max(brokenAt ?? 0, c.t);
    }
  }

  // 2) Search the longest window (60 -> 20) that qualifies; window must start after any breakout.
  const maxLen = Math.min(RANGE_MAX_BARS, closed.length);
  let best: DetectedRange | null = null;
  let lastWhy = "";
  for (let len = maxLen; len >= RANGE_MIN_BARS; len -= 2) {
    const win = closed.slice(closed.length - len);
    if (brokenAt != null && win[0].t <= brokenAt) continue;
    const w = windowRange(win);
    if (w.ok && w.r) {
      best = { ...w.r, rangeStart: win[0].t };
      break;
    }
    lastWhy = w.why ?? lastWhy;
  }

  if (best) {
    // 5m confirmation: reject if the 5m closes over the range span trend strongly.
    const span = closed.filter((c) => c.t >= best!.rangeStart);
    const c5 = aggregate5m(span);
    if (c5.length >= 6) {
      const er5 = efficiencyRatio(c5.map((c) => c.c));
      const drift5 = Math.abs(c5[c5.length - 1].c - c5[0].c) / best.width;
      if (er5 > 0.6 && drift5 > 0.5) return { state: "TREND", range: null, reason: "tendance confirmée en 5m" };
    }
    return { state: "RANGE", range: best, reason: "range " + best.bars + " bougies · " + best.topTouches + " touches haut / " + best.bottomTouches + " bas" };
  }

  if (brokenAt != null && (opts.blockedAfter != null || active)) {
    return { state: "BREAKOUT", range: null, reason: "cassure du range · bloqué jusqu'à un nouveau range", brokenAt };
  }
  return { state: "TREND", range: null, reason: lastWhy || "pas de range" };
}

/** Live-tick breakout: price beyond top or bottom + buffer (no waiting for candle close). */
export function liveBreakout(range: { top: number; bottom: number; width: number; atr: number }, price: number, spread: number): "UP" | "DOWN" | null {
  const buf = breakoutBuffer(range.atr, spread, range.width);
  if (price > range.top + buf) return "UP";
  if (price < range.bottom - buf) return "DOWN";
  return null;
}

export interface ZoneSignal {
  direction: TradeDirection | null;
  zonePos: number; // 0 = bottom, 1 = top
  rejection: boolean;
  why: string;
}

/** Entry zones: BUY in bottom 20% with rejection up; SELL in top 20% with rejection down; nothing in the middle. */
export function zoneSignal(range: DetectedRange, price: number, closed: ScalpCandle[]): ZoneSignal {
  const pos = (price - range.bottom) / range.width;
  const recent = closed.slice(-2);
  if (recent.length < 2) return { direction: null, zonePos: pos, rejection: false, why: "pas assez de bougies" };
  const [prev, last] = recent;
  const bottomZoneTop = range.bottom + RANGE_ZONE_FRAC * range.width;
  const topZoneBottom = range.top - RANGE_ZONE_FRAC * range.width;
  if (price >= range.bottom && price <= bottomZoneTop) {
    const touched = recent.some((c) => c.l <= bottomZoneTop);
    const wick = (c: ScalpCandle) => Math.min(c.o, c.c) - c.l;
    const body = (c: ScalpCandle) => Math.abs(c.c - c.o);
    const rejection = touched && (recent.some((c) => wick(c) >= Math.max(body(c), 0.15 * range.width * 0.2)) || last.c > last.o || last.c > prev.c);
    return { direction: rejection ? "BUY" : null, zonePos: pos, rejection, why: rejection ? "zone basse + rejet haussier" : "zone basse, attente d'un rejet" };
  }
  if (price <= range.top && price >= topZoneBottom) {
    const touched = recent.some((c) => c.h >= topZoneBottom);
    const wick = (c: ScalpCandle) => c.h - Math.max(c.o, c.c);
    const body = (c: ScalpCandle) => Math.abs(c.c - c.o);
    const rejection = touched && (recent.some((c) => wick(c) >= Math.max(body(c), 0.15 * range.width * 0.2)) || last.c < last.o || last.c < prev.c);
    return { direction: rejection ? "SELL" : null, zonePos: pos, rejection, why: rejection ? "zone haute + rejet baissier" : "zone haute, attente d'un rejet" };
  }
  return { direction: null, zonePos: pos, rejection: false, why: pos < 0 || pos > 1 ? "prix hors du range" : "zone médiane : pas d'entrée" };
}

export interface RangePlan {
  ok: boolean;
  why?: string;
  lotSize: number;
  lotMult: number;
  targetPrice: number;
  stopPrice: number;
  targetUsd: number;
  stopUsd: number;
}

/**
 * Plan a range trade: target = range middle, stop = just outside the played edge + ATR buffer + spread.
 * Lot is scaled from the instrument base lot so the profit to the middle ≈ $1.75 (1.50–2.00),
 * while keeping the stop loss <= $4. Otherwise the symbol is skipped.
 */
export function planRangeTrade(
  range: DetectedRange,
  direction: TradeDirection,
  entry: number,
  spread: number,
  baseLot: number,
  usdPerUnitAtBaseLot: number,
  round2: (n: number) => number = (n) => Math.round(n * 100) / 100,
): RangePlan {
  const fail = (why: string): RangePlan => ({ ok: false, why, lotSize: baseLot, lotMult: 1, targetPrice: 0, stopPrice: 0, targetUsd: 0, stopUsd: 0 });
  const targetPrice = range.mid;
  const buf = Math.max(RANGE_SL_ATR * range.atr, spread) + spread;
  const stopPrice = direction === "BUY" ? range.bottom - buf : range.top + buf;
  const rewardDist = direction === "BUY" ? targetPrice - entry : entry - targetPrice;
  const riskDist = direction === "BUY" ? entry - stopPrice : stopPrice - entry;
  if (!(rewardDist > 0)) return fail("prix déjà au-delà du milieu");
  if (!(riskDist > 0)) return fail("stop invalide");
  if (spread > RANGE_SPREAD_MAX_FRAC * rewardDist) return fail("spread > 15% de la distance à la cible");
  const baseRewardUsd = rewardDist * usdPerUnitAtBaseLot;
  let mult = RANGE_TARGET_USD / baseRewardUsd;
  mult = Math.min(RANGE_MAX_LOT_MULT, Math.max(RANGE_MIN_LOT_MULT, mult));
  // round lot to 0.01 lot steps
  let lot = Math.round(baseLot * mult * 100) / 100;
  if (lot < 0.01) lot = 0.01;
  mult = lot / baseLot;
  const targetUsd = round2(baseRewardUsd * mult);
  const stopUsd = round2(riskDist * usdPerUnitAtBaseLot * mult);
  if (targetUsd < RANGE_TARGET_MIN_USD - 0.05 || targetUsd > RANGE_TARGET_MAX_USD + 0.1) return fail("cible ≈ " + targetUsd.toFixed(2) + " $ hors 1,50–2,00 $");
  if (stopUsd > RANGE_MAX_STOP_USD) return fail("stop " + stopUsd.toFixed(2) + " $ trop large");
  return { ok: true, lotSize: lot, lotMult: mult, targetPrice, stopPrice, targetUsd, stopUsd };
}
