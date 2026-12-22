import type { Candidate, MarketTrade } from "../types.ts";

export interface ShillReport {
  agent: "SHILL";
  token: string;
  bullishSentiment: number; // 0..100
  bearishSentiment: number; // 0..100
  manipulationRisk: number; // 0..100
  chiefScore: number; // 0..5 (Spec Part 15)
  socialApiCoverage: "dex-metadata-only";
  warning: string | null;
  summary: string;
  confidence: number;
  processingMs: number;
  ts: number;
}

/**
 * SHILL — Social Sentiment & Manipulation Intelligence (Spec Part 10).
 * Honest scope: X/Twitter, Telegram, Discord, and Reddit APIs are not connected on this server.
 * Uses real public DEX activity/volume vs price-spike divergence to detect hype-without-volume manipulation.
 * Never fabricates social posts. Never executes transactions.
 */
export function runShill(candidate: Candidate, trades: MarketTrade[]): ShillReport {
  const t0 = Date.now();
  const m5 = candidate.priceChangeM5;
  const vol1h = candidate.volumeH1;
  const liq = candidate.liquidityUsd;

  let manipulationRisk = 20;
  let warning: string | null = null;

  // Heavy spike with weak real trading volume or shallow liquidity -> manipulation warning
  if (m5 >= 35 && vol1h < 5000) {
    manipulationRisk += 45;
    warning = "Price spike without real volume confirmation";
  }
  if (liq > 0 && vol1h > liq * 40 && trades.length < 4) {
    manipulationRisk += 25;
    warning = warning ?? "Abnormal volume/liquidity ratio with thin swap count";
  }
  if (candidate.mixerCluster) {
    manipulationRisk += 20;
  }
  manipulationRisk = Math.max(0, Math.min(100, manipulationRisk));

  let bullishSentiment = 45;
  let bearishSentiment = 30;
  if (m5 > 1 && m5 < 30 && vol1h >= 3000) {
    bullishSentiment = Math.min(85, Math.round(55 + m5));
    bearishSentiment = Math.max(10, 35 - Math.round(m5 / 2));
  } else if (m5 < -3) {
    bearishSentiment = Math.min(85, Math.round(45 + Math.abs(m5)));
    bullishSentiment = Math.max(15, 40 - Math.round(Math.abs(m5) / 2));
  }

  // Map to CHIEF 0..5 points
  const chiefScore =
    manipulationRisk >= 65 ? 0 : Math.max(0, Math.min(5, Math.round(((bullishSentiment - manipulationRisk * 0.4) / 100) * 5)));

  const summary =
    "Bull " +
    bullishSentiment +
    " · Bear " +
    bearishSentiment +
    " · Manip " +
    manipulationRisk +
    (warning ? " (" + warning + ")" : " (DEX activity proxy; no X/TG API)");

  return {
    agent: "SHILL",
    token: candidate.symbol,
    bullishSentiment,
    bearishSentiment,
    manipulationRisk,
    chiefScore,
    socialApiCoverage: "dex-metadata-only",
    warning,
    summary,
    confidence: 45,
    processingMs: Math.max(1, Date.now() - t0),
    ts: Date.now(),
  };
}
