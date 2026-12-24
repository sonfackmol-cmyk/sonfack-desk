import { INSTRUMENTS, isTickFreshForTrading, usdPerPriceUnit } from "./scalperGuard.ts";
import {
  RANGE_MAX_HOLD_SEC,
  assessRange,
  closedCandles,
  liveBreakout,
  planRangeTrade,
  zoneSignal,
  type DetectedRange,
} from "./scalperRange.ts";
import type { AnalystProposal, InstrumentSpec, LiveTick, RangeView, ScalpCandle, SymbolScanRow, TradeDirection } from "./scalperTypes.ts";

export const SCALP_TARGET_USD = 1.75;
export const SCALP_STOP_USD = 1.75;
export const SCALP_BREAKEVEN_TRIGGER_USD = 1.10;
export const SCALP_BREAKEVEN_LOCK_USD = 0.15;
export const SCALP_MAX_HOLD_SEC = 150; // legacy positions only
export const SCALP_MIN_SCORE = 62;

export function computeEma(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i += 1) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function computeRsi(closes: number[], period = 7): number {
  if (closes.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  const start = closes.length - period;
  for (let i = start; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return gains > 0 ? 95 : 50;
  const rs = gains / losses;
  return Math.round((100 - 100 / (1 + rs)) * 10) / 10;
}

export function computeAtr(candles: ScalpCandle[], period = 10): number {
  if (candles.length < 2) return 0;
  const slice = candles.slice(-Math.min(candles.length, period + 1));
  let sum = 0;
  let count = 0;
  for (let i = 1; i < slice.length; i += 1) {
    const c = slice[i];
    const prev = slice[i - 1].c;
    const tr = Math.max(c.h - c.l, Math.abs(c.h - prev), Math.abs(c.l - prev));
    sum += tr;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

export interface ScanEvaluation {
  row: SymbolScanRow;
  proposal: AnalystProposal | null;
  range: DetectedRange | null;
  state: "RANGE" | "TREND" | "BREAKOUT" | "NODATA";
  brokenAt?: number;
}

export interface RangeContext {
  blockedAfter: number | null;
  active: DetectedRange | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function rangeView(state: RangeAssessmentState, r: DetectedRange | null): RangeView {
  return {
    state,
    rangeStart: r?.rangeStart ?? null,
    top: r?.top ?? null,
    bottom: r?.bottom ?? null,
    mid: r?.mid ?? null,
    bars: r?.bars ?? 0,
    topTouches: r?.topTouches ?? 0,
    bottomTouches: r?.bottomTouches ?? 0,
  };
}
type RangeAssessmentState = "RANGE" | "TREND" | "BREAKOUT" | "NODATA";

/**
 * ANALYSTE — RANGE-ONLY evaluation of one instrument on closed real 1m candles + live bid/ask.
 * Replaces the EMA/momentum breakout entries. Proposes a trade only when:
 *  - a range is detected (multiple rotations, flat slope, low efficiency, small drift),
 *  - the range was not broken (live tick beyond edge + buffer => CASSURE),
 *  - price is in the bottom 20% (BUY) or top 20% (SELL) with a rejection sign,
 *  - the range is wide enough vs spread and the lot can be sized for ≈ +$1.75 to the middle.
 */
export function evaluateInstrument(
  spec: InstrumentSpec,
  tick: LiveTick | null,
  candles: ScalpCandle[],
  rates: { eurusd?: number; usdjpy?: number },
  activeSymbol: string | null,
  cooldownUntilMap: Map<string, number>,
  nowMs = Date.now(),
  ctx: RangeContext = { blockedAfter: null, active: null },
): ScanEvaluation {
  const fresh = isTickFreshForTrading(spec, tick, nowMs);
  const perUnit = usdPerPriceUnit(spec, rates);
  const bid = tick?.bid ?? 0;
  const ask = tick?.ask ?? 0;
  const mid = tick?.mid ?? 0;
  const spread = tick?.spread ?? 0;
  const spreadUsd = round2(spread * perUnit);
  const ageSec = tick ? Math.max(0, Math.round((nowMs - tick.ts) / 1000)) : 9999;
  const closes = candles.map((c) => c.c);
  const changePct =
    closes.length >= 2 && closes[0] > 0 ? Math.round(((closes[closes.length - 1] - closes[0]) / closes[0]) * 10000) / 100 : 0;
  const emaFastArr = computeEma(closes, 9);
  const emaSlowArr = computeEma(closes, 21);
  const emaFast = emaFastArr[emaFastArr.length - 1] ?? mid;
  const emaSlow = emaSlowArr[emaSlowArr.length - 1] ?? mid;
  const rsi = computeRsi(closes, 7);
  const atrUsd = round2(computeAtr(candles, 10) * perUnit);
  const trend: "UP" | "DOWN" | "FLAT" = emaFast > emaSlow * 1.00002 ? "UP" : emaFast < emaSlow * 0.99998 ? "DOWN" : "FLAT";

  const closed = closedCandles(candles, nowMs);
  const assess = assessRange(closed, { blockedAfter: ctx.blockedAfter, active: ctx.active, spread });
  let state = assess.state;
  let range = assess.range;
  let brokenAt = assess.brokenAt;

  // Live-tick breakout of a detected range (Mol: detect on live price, no waiting for close).
  if (state === "RANGE" && range && mid > 0 && liveBreakout(range, mid, spread)) {
    brokenAt = closed.length ? closed[closed.length - 1].t : nowMs;
    state = "BREAKOUT";
    range = null;
  }
  const rangeState: SymbolScanRow["rangeState"] =
    state === "RANGE" ? "EN RANGE" : state === "BREAKOUT" ? "CASSURE" : state === "TREND" ? "TENDANCE" : "—";

  const makeRow = (
    statusLabel: string,
    tradable: boolean,
    direction: TradeDirection | null,
    score: number,
    reason: string,
  ): SymbolScanRow => ({
    symbol: spec.symbol,
    label: spec.label,
    category: spec.category,
    color: spec.color,
    decimals: spec.decimals,
    sourceLabel: spec.sourceLabel,
    bid,
    ask,
    mid,
    spread,
    spreadUsd,
    changePct,
    ageSec,
    marketOpen: fresh.open,
    tradable,
    statusLabel: activeSymbol === spec.symbol ? "EN COURS" : statusLabel,
    trend,
    direction,
    score,
    rsi,
    atrUsd,
    reason,
    candlesCount: candles.length,
    rangeState: fresh.open ? rangeState : "—",
    range: rangeView(state, range),
  });

  const done = (row: SymbolScanRow, proposal: AnalystProposal | null): ScanEvaluation => ({ row, proposal, range, state, brokenAt });

  if (!fresh.open || !tick) return done(makeRow("FERMÉ", false, null, 0, fresh.reason ?? "Marché fermé"), null);
  if (state !== "RANGE" || !range) {
    const label = state === "BREAKOUT" ? "CASSURE" : state === "NODATA" ? "CHARG." : "TENDANCE";
    return done(makeRow(label, false, null, state === "BREAKOUT" ? 5 : 10, assess.reason), null);
  }
  if (spreadUsd > spec.maxSpreadUsd) {
    return done(makeRow("SPREAD", false, null, 20, "Spread trop large ($" + spreadUsd.toFixed(2) + ")"), null);
  }
  const cdUntil = cooldownUntilMap.get(spec.symbol) ?? 0;
  if (nowMs < cdUntil) {
    return done(makeRow("EN RANGE", true, null, 30, "Pause post-trade (" + Math.ceil((cdUntil - nowMs) / 1000) + "s)"), null);
  }

  const z = zoneSignal(range, mid, closed);
  if (!z.direction) {
    return done(makeRow("EN RANGE", true, null, 40, z.why + " · " + assess.reason), null);
  }
  const direction = z.direction;
  const entry = direction === "BUY" ? ask : bid;
  const plan = planRangeTrade(range, direction, entry, spread, spec.lotSize, perUnit);
  if (!plan.ok) {
    return done(makeRow("EN RANGE", true, direction, 45, (plan.why ?? "plan refusé") + " · " + z.why), null);
  }
  const edge: "BAS" | "HAUT" = direction === "BUY" ? "BAS" : "HAUT";
  const edgeTxt = edge === "BAS" ? "joue le BAS du range" : "joue le HAUT du range";
  const d = spec.decimals;
  const score = Math.min(100, Math.round(55 + range.topTouches * 4 + range.bottomTouches * 4 + (1 - range.efficiency) * 15));
  const reason =
    edgeTxt + " · " + z.why + " · range " + range.bottom.toFixed(d) + " – " + range.top.toFixed(d) +
    " · cible milieu " + range.mid.toFixed(d) + " (+" + plan.targetUsd.toFixed(2) + " $) · " + plan.lotSize + " lot";

  const proposal: AnalystProposal = {
    symbol: spec.symbol,
    label: spec.label,
    direction,
    score,
    reason,
    entryRef: entry,
    bid,
    ask,
    spreadUsd,
    atrUsd,
    emaFast,
    emaSlow,
    rsi,
    targetUsd: plan.targetUsd,
    stopUsd: plan.stopUsd,
    preparedAt: nowMs,
    valid: true,
    statusText: activeSymbol ? "Prêt dès clôture " + activeSymbol : "Signal " + direction + " " + edgeTxt,
    edge,
    rangeTop: range.top,
    rangeBottom: range.bottom,
    rangeMid: range.mid,
    rangeStart: range.rangeStart,
    rangeAtr: range.atr,
    lotSize: plan.lotSize,
    lotMult: plan.lotMult,
    stopPrice: plan.stopPrice,
    targetPrice: plan.targetPrice,
  };
  void RANGE_MAX_HOLD_SEC;
  return done(makeRow("PRÊT", true, direction, score, reason), proposal);
}

/** Run ANALYSTE across all instruments and pick the best next range proposal. */
export function runAnalystScan(
  getTick: (symbol: string) => LiveTick | null,
  getCandles: (symbol: string) => ScalpCandle[],
  rates: { eurusd?: number; usdjpy?: number },
  activeSymbol: string | null,
  cooldownUntilMap: Map<string, number>,
  nowMs = Date.now(),
  getCtx: (symbol: string) => RangeContext = () => ({ blockedAfter: null, active: null }),
): { rows: SymbolScanRow[]; bestProposal: AnalystProposal | null; evals: Map<string, ScanEvaluation> } {
  const rows: SymbolScanRow[] = [];
  const proposals: AnalystProposal[] = [];
  const evals = new Map<string, ScanEvaluation>();
  for (const spec of INSTRUMENTS) {
    const ev = evaluateInstrument(spec, getTick(spec.symbol), getCandles(spec.symbol), rates, activeSymbol, cooldownUntilMap, nowMs, getCtx(spec.symbol));
    rows.push(ev.row);
    evals.set(spec.symbol, ev);
    if (ev.proposal) proposals.push(ev.proposal);
  }
  proposals.sort((a, b) => {
    const aActive = a.symbol === activeSymbol ? -8 : 0;
    const bActive = b.symbol === activeSymbol ? -8 : 0;
    return b.score + bActive - (a.score + aActive);
  });
  return { rows, bestProposal: proposals[0] ?? null, evals };
}
