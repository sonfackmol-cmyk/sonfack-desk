import { INSTRUMENTS, isTickFreshForTrading, usdPerPriceUnit } from "./scalperGuard.ts";
import type { AnalystProposal, InstrumentSpec, LiveTick, ScalpCandle, SymbolScanRow, TradeDirection } from "./scalperTypes.ts";

export const SCALP_TARGET_USD = 1.75;
export const SCALP_STOP_USD = 1.75;
export const SCALP_BREAKEVEN_TRIGGER_USD = 1.10;
export const SCALP_BREAKEVEN_LOCK_USD = 0.15;
export const SCALP_MAX_HOLD_SEC = 150; // 2m30s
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
}

/**
 * ANALYST agent evaluation for one instrument on real 1-minute candles + live bid/ask.
 * Strategy: EMA 9/21 trend alignment + 1m breakout / pullback-continuation + RSI 7 filter
 * + strict spread-to-volatility (ATR) gate so we only scalp instruments actually moving right now.
 */
export function evaluateInstrument(
  spec: InstrumentSpec,
  tick: LiveTick | null,
  candles: ScalpCandle[],
  rates: { eurusd?: number; usdjpy?: number },
  activeSymbol: string | null,
  cooldownUntilMap: Map<string, number>,
  nowMs = Date.now(),
): ScanEvaluation {
  const fresh = isTickFreshForTrading(spec, tick, nowMs);
  const perUnit = usdPerPriceUnit(spec, rates);
  const bid = tick?.bid ?? 0;
  const ask = tick?.ask ?? 0;
  const mid = tick?.mid ?? 0;
  const spread = tick?.spread ?? 0;
  const spreadUsd = Math.round(spread * perUnit * 100) / 100;
  const ageSec = tick ? Math.max(0, Math.round((nowMs - tick.ts) / 1000)) : 9999;

  const closes = candles.map((c) => c.c);
  if (mid > 0 && (closes.length === 0 || Math.abs(closes[closes.length - 1] - mid) > 0)) {
    closes[closes.length - 1] = mid;
  }
  const changePct =
    closes.length >= 2 && closes[0] > 0
      ? Math.round(((closes[closes.length - 1] - closes[0]) / closes[0]) * 10000) / 100
      : 0;

  const emaFastArr = computeEma(closes, 9);
  const emaSlowArr = computeEma(closes, 21);
  const emaFast = emaFastArr[emaFastArr.length - 1] ?? mid;
  const emaSlow = emaSlowArr[emaSlowArr.length - 1] ?? mid;
  const rsi = computeRsi(closes, 7);
  const atrPrice = computeAtr(candles, 10);
  const atrUsd = Math.round(atrPrice * perUnit * 100) / 100;

  const trend: "UP" | "DOWN" | "FLAT" =
    emaFast > emaSlow * 1.00002 ? "UP" : emaFast < emaSlow * 0.99998 ? "DOWN" : "FLAT";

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
  });

  if (!fresh.open || !tick) {
    return { row: makeRow("FERMÉ", false, null, 0, fresh.reason ?? "Marché fermé"), proposal: null };
  }
  if (candles.length < 15) {
    return { row: makeRow("CHARG.", false, null, 15, `Historique 1m en cours (${candles.length}/15)`), proposal: null };
  }
  if (spreadUsd > spec.maxSpreadUsd) {
    return {
      row: makeRow("SPREAD", false, null, 20, `Spread trop large ($${spreadUsd.toFixed(2)} > $${spec.maxSpreadUsd.toFixed(2)})`),
      proposal: null,
    };
  }
  // Volatility gate: 1-minute ATR must be meaningful enough to reach $1.75 in 1–3 min and beat spread
  const minAtrUsd = Math.max(0.45, spreadUsd * 2.2);
  if (atrUsd < minAtrUsd) {
    return {
      row: makeRow("CALME", false, null, 28, `Volatilité 1m faible (ATR $${atrUsd.toFixed(2)} < $${minAtrUsd.toFixed(2)})`),
      proposal: null,
    };
  }

  const cdUntil = cooldownUntilMap.get(spec.symbol) ?? 0;
  if (nowMs < cdUntil) {
    const rem = Math.ceil((cdUntil - nowMs) / 1000);
    return { row: makeRow("PAUSE", false, null, 30, `Cooldown post-trade (${rem}s)`), proposal: null };
  }

  // Evaluate BUY vs SELL setup
  const prev3 = candles.slice(-4, -1);
  const lastCandle = candles[candles.length - 1];
  const prevCandle = candles[candles.length - 2];
  const high3 = Math.max(...prev3.map((c) => c.h));
  const low3 = Math.min(...prev3.map((c) => c.l));
  const emaSlopeUp = emaFastArr.length >= 3 && emaFastArr[emaFastArr.length - 1] > emaFastArr[emaFastArr.length - 3];
  const emaSlopeDown = emaFastArr.length >= 3 && emaFastArr[emaFastArr.length - 1] < emaFastArr[emaFastArr.length - 3];

  let buyScore = 0;
  const buyReasons: string[] = [];
  if (trend === "UP") { buyScore += 28; buyReasons.push("EMA9>EMA21"); }
  if (emaSlopeUp) { buyScore += 12; buyReasons.push("pente haussière"); }
  if (mid > lastCandle.o && mid >= prevCandle.c) { buyScore += 18; buyReasons.push("impulsion 1m+"); }
  if (mid >= high3 - atrPrice * 0.15) { buyScore += 16; buyReasons.push("cassure micro-haut"); }
  if (rsi >= 48 && rsi <= 72) { buyScore += 14; buyReasons.push(`RSI ${rsi}`); }
  else if (rsi > 78) { buyScore -= 18; }
  if (atrUsd >= spreadUsd * 4) { buyScore += 10; buyReasons.push("ratio ATR/spread fort"); }

  let sellScore = 0;
  const sellReasons: string[] = [];
  if (trend === "DOWN") { sellScore += 28; sellReasons.push("EMA9<EMA21"); }
  if (emaSlopeDown) { sellScore += 12; sellReasons.push("pente baissière"); }
  if (mid < lastCandle.o && mid <= prevCandle.c) { sellScore += 18; sellReasons.push("impulsion 1m-"); }
  if (mid <= low3 + atrPrice * 0.15) { sellScore += 16; sellReasons.push("cassure micro-bas"); }
  if (rsi <= 52 && rsi >= 28) { sellScore += 14; sellReasons.push(`RSI ${rsi}`); }
  else if (rsi < 22) { sellScore -= 18; }
  if (atrUsd >= spreadUsd * 4) { sellScore += 10; sellReasons.push("ratio ATR/spread fort"); }

  const direction: TradeDirection = buyScore >= sellScore ? "BUY" : "SELL";
  const score = Math.max(0, Math.min(100, direction === "BUY" ? buyScore : sellScore));
  const reason = (direction === "BUY" ? buyReasons : sellReasons).join(" · ") || "Observation";

  const ready = score >= SCALP_MIN_SCORE;
  const proposal: AnalystProposal | null = ready
    ? {
        symbol: spec.symbol,
        label: spec.label,
        direction,
        score,
        reason,
        entryRef: direction === "BUY" ? ask : bid,
        bid,
        ask,
        spreadUsd,
        atrUsd,
        emaFast,
        emaSlow,
        rsi,
        targetUsd: SCALP_TARGET_USD,
        stopUsd: SCALP_STOP_USD,
        preparedAt: nowMs,
        valid: true,
        statusText: activeSymbol
          ? `Prêt dès clôture ${activeSymbol}`
          : `Signal ${direction} validé (${score}/100)`,
      }
    : null;

  return {
    row: makeRow(ready ? "PRÊT" : "LIVE", true, direction, score, reason),
    proposal,
  };
}

/** Run ANALYST across all 8 instruments and pick the best next proposal. */
export function runAnalystScan(
  getTick: (symbol: string) => LiveTick | null,
  getCandles: (symbol: string) => ScalpCandle[],
  rates: { eurusd?: number; usdjpy?: number },
  activeSymbol: string | null,
  cooldownUntilMap: Map<string, number>,
  nowMs = Date.now(),
): { rows: SymbolScanRow[]; bestProposal: AnalystProposal | null } {
  const rows: SymbolScanRow[] = [];
  const proposals: AnalystProposal[] = [];

  for (const spec of INSTRUMENTS) {
    const ev = evaluateInstrument(
      spec,
      getTick(spec.symbol),
      getCandles(spec.symbol),
      rates,
      activeSymbol,
      cooldownUntilMap,
      nowMs,
    );
    rows.push(ev.row);
    if (ev.proposal) proposals.push(ev.proposal);
  }

  // Prefer non-active symbol when a position is open so the analyst prepares the NEXT rotation seamlessly
  proposals.sort((a, b) => {
    const aActive = a.symbol === activeSymbol ? -8 : 0;
    const bActive = b.symbol === activeSymbol ? -8 : 0;
    return b.score + bActive - (a.score + aActive);
  });

  return { rows, bestProposal: proposals[0] ?? null };
}
