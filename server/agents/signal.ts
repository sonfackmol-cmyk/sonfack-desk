import { aggregateCandles, analyzeSMC, DEFAULT_SMC_CONFIG, type Candle, type SmcAnalysis, type SmcConfig } from "../smc.ts";
import type { MarketTrade } from "../types.ts";

export interface MultiTimeframeSignalReport {
  agent: "SIGNAL";
  token: string;
  primary: SmcAnalysis; // 1m entry refinement (or 5m if sufficient)
  context5m: SmcAnalysis;
  context15m: SmcAnalysis;
  mtfAligned: boolean;
  processingMs: number;
  ts: number;
}

/**
 * SIGNAL — Advanced Smart Money Concepts Engine (Spec Part 11).
 * Analyzes 1m (entry refinement), 5m (scalping context), and 15m (broader context) on CLOSED candles.
 * SIGNAL recommends; CHIEF decides.
 */
export function runSignal(
  token: string,
  candles1m: Candle[],
  livePrice: number,
  trades: MarketTrade[],
  liquidityUsd: number,
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
): MultiTimeframeSignalReport {
  const t0 = Date.now();
  const c5m = aggregateCandles(candles1m, 5);
  const c15m = aggregateCandles(candles1m, 15);

  const m1 = analyzeSMC(candles1m, livePrice, trades, liquidityUsd, "1m", cfg, true);
  const m5 = analyzeSMC(c5m, livePrice, trades, liquidityUsd, "5m", cfg, true);
  const m15 = analyzeSMC(c15m, livePrice, trades, liquidityUsd, "15m", cfg, true);

  // Use 5m if it has a confirmed setup, otherwise 1m for entry refinement with 5m/15m context
  const primary = m5.state === "BULLISH_SETUP" ? m5 : m1;
  const mtfAligned =
    m5.direction !== "bearish" && m15.direction !== "bearish" && !m5.bearishMssConfirmed;

  return {
    agent: "SIGNAL",
    token,
    primary,
    context5m: m5,
    context15m: m15,
    mtfAligned,
    processingMs: Math.max(1, Date.now() - t0),
    ts: Date.now(),
  };
}
