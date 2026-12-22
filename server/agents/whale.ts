import type { Candidate, MarketTrade } from "../types.ts";

export interface WhaleReport {
  agent: "WHALE";
  token: string;
  accumulationScore: number; // 0..100
  distributionScore: number; // 0..100
  concentrationRisk: number; // 0..100
  chiefScore: number; // 0..10 (Spec Part 15)
  largeBuyCount: number;
  largeSellCount: number;
  netWhaleFlowUsd: number;
  summary: string;
  confidence: number;
  processingMs: number;
  ts: number;
}

/**
 * WHALE — On-Chain Whale Intelligence (Spec Part 6).
 * Analyzes real pool swaps & holder distribution.
 * Critical rule: a single large buy is NOT automatically bullish; requires consistent buying without equivalent distribution.
 */
export function runWhale(candidate: Candidate, trades: MarketTrade[]): WhaleReport {
  const t0 = Date.now();
  const sizes = trades.map((t) => t.sizeUsd).filter((s) => s > 0);
  const avgSize = sizes.length > 0 ? sizes.reduce((a, b) => a + b, 0) / sizes.length : 0;
  const largeThreshold = Math.max(50, avgSize * 1.8);

  let largeBuyCount = 0;
  let largeSellCount = 0;
  let largeBuyUsd = 0;
  let largeSellUsd = 0;
  let totalBuyUsd = 0;
  let totalSellUsd = 0;

  for (const tr of trades) {
    if (tr.side === "buy") {
      totalBuyUsd += tr.sizeUsd;
      if (tr.sizeUsd >= largeThreshold) {
        largeBuyCount += 1;
        largeBuyUsd += tr.sizeUsd;
      }
    } else {
      totalSellUsd += tr.sizeUsd;
      if (tr.sizeUsd >= largeThreshold) {
        largeSellCount += 1;
        largeSellUsd += tr.sizeUsd;
      }
    }
  }

  const netWhaleFlowUsd = largeBuyUsd - largeSellUsd;

  // Concentration risk (0..100)
  const concentrationRisk = candidate.top10Known
    ? Math.max(0, Math.min(100, Math.round(candidate.top10Pct * 2.2 + (candidate.mixerCluster ? 35 : 0))))
    : 65;

  // Accumulation score (0..100): requires multiple significant buys without matching distribution
  let accumulationScore = 30;
  if (largeBuyCount >= 2 && largeBuyUsd > largeSellUsd * 1.3 && candidate.liquidityUsd >= 2000) {
    accumulationScore += Math.min(50, largeBuyCount * 15);
  } else if (largeBuyCount === 1 && largeSellCount === 0) {
    // Spec critical rule: single large buy alone is not automatically bullish
    accumulationScore += 10;
  }
  if (totalBuyUsd > totalSellUsd * 1.15 && trades.length >= 4) accumulationScore += 15;
  accumulationScore = Math.max(0, Math.min(100, accumulationScore));

  // Distribution score (0..100)
  let distributionScore = 15;
  if (largeSellCount >= 2 && largeSellUsd > largeBuyUsd * 1.2) {
    distributionScore += Math.min(60, largeSellCount * 18);
  } else if (largeSellCount >= 1 && totalSellUsd > totalBuyUsd) {
    distributionScore += 25;
  }
  if (concentrationRisk >= 60) distributionScore += 15;
  distributionScore = Math.max(0, Math.min(100, distributionScore));

  // Map to CHIEF 0..10 points
  const rawNet = (accumulationScore - distributionScore * 0.6 - concentrationRisk * 0.25) / 10;
  const chiefScore = Math.max(0, Math.min(10, Math.round(5 + rawNet)));
  const confidence = trades.length >= 6 ? 82 : trades.length > 0 ? 58 : 35;

  const summary =
    "Acc " +
    accumulationScore +
    "/100 · Dist " +
    distributionScore +
    "/100 · Conc " +
    concentrationRisk +
    "/100 (large B/S " +
    largeBuyCount +
    "/" +
    largeSellCount +
    ")";

  return {
    agent: "WHALE",
    token: candidate.symbol,
    accumulationScore,
    distributionScore,
    concentrationRisk,
    chiefScore,
    largeBuyCount,
    largeSellCount,
    netWhaleFlowUsd,
    summary,
    confidence,
    processingMs: Math.max(1, Date.now() - t0),
    ts: Date.now(),
  };
}
