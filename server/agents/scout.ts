import type { Candidate } from "../types.ts";

export interface ScoutReport {
  agent: "SCOUT";
  token: string;
  market: string;
  momentumScore: number; // 0..100
  liquidityScore: number; // 0..100
  activityScore: number; // 0..100
  marketQualityScore: number; // 0..100
  chiefScore: number; // 0..10 (Spec Part 15)
  priority: number;
  signals: string[];
  processingMs: number;
  ts: number;
}

export function runScout(candidate: Candidate, tradeCount = 0): ScoutReport {
  const t0 = Date.now();
  const signals: string[] = [];

  // Liquidity score (0..100)
  const liq = Math.max(0, candidate.liquidityUsd);
  let liquidityScore = 0;
  if (liq >= 50_000) liquidityScore = 100;
  else if (liq >= 20_000) liquidityScore = 85;
  else if (liq >= 10_000) liquidityScore = 70;
  else if (liq >= 5_000) liquidityScore = 55;
  else if (liq >= 1_500) liquidityScore = 35;
  else if (liq >= 500) liquidityScore = 15;
  if (liq >= 10_000) signals.push("healthy_liquidity");

  // Activity / volume expansion score (0..100)
  const vol1h = Math.max(0, candidate.volumeH1);
  const vol24h = Math.max(0, candidate.volumeH24);
  const relVol = vol24h > 0 ? vol1h / (vol24h / 24) : 0;
  let activityScore = 0;
  if (vol1h >= 25_000) activityScore += 45;
  else if (vol1h >= 5_000) activityScore += 30;
  else if (vol1h >= 1_000) activityScore += 18;
  if (relVol >= 2.0) {
    activityScore += 35;
    signals.push("volume_expansion");
  } else if (relVol >= 1.2) {
    activityScore += 20;
  }
  if (tradeCount >= 8) {
    activityScore += 20;
    signals.push("active_tx_flow");
  } else if (tradeCount >= 3) {
    activityScore += 10;
  }
  activityScore = Math.min(100, activityScore);

  // Momentum & volatility score (0..100)
  const m5 = candidate.priceChangeM5;
  const h24 = candidate.priceChangeH24;
  let momentumScore = 40;
  if (m5 > 0.5 && m5 < 25) {
    momentumScore += 35;
    signals.push("bullish_m5_momentum");
  } else if (m5 >= 25) {
    momentumScore += 10;
    signals.push("extreme_m5_spike");
  } else if (m5 < -5) {
    momentumScore += 20; // potential liquidity sweep pullback
    signals.push("pullback_sweep_watch");
  }
  if (h24 > 0 && h24 < 300) momentumScore += 25;
  else if (h24 < -40) momentumScore -= 15;
  momentumScore = Math.max(0, Math.min(100, momentumScore));

  const marketQualityScore = Math.round(liquidityScore * 0.45 + activityScore * 0.35 + momentumScore * 0.2);
  const chiefScore = Math.max(0, Math.min(10, Math.round(marketQualityScore / 10)));

  return {
    agent: "SCOUT",
    token: candidate.symbol,
    market: candidate.dexId || "solana",
    momentumScore,
    liquidityScore,
    activityScore,
    marketQualityScore,
    chiefScore,
    priority: marketQualityScore,
    signals,
    processingMs: Math.max(1, Date.now() - t0),
    ts: Date.now(),
  };
}
