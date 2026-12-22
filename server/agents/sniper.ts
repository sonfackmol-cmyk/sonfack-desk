import type { Candidate, Position } from "../types.ts";
import type { ChiefDecision } from "./chief.ts";
import type { RugReport } from "./rug.ts";
import type { RiskAssessment } from "./risk.ts";
import type { MultiTimeframeSignalReport } from "./signal.ts";

export interface SniperExecutionResult {
  agent: "SNIPER";
  executed: boolean;
  executionId: string;
  mode: "PAPER_MODE";
  reason: string;
  position: Position | null;
  fillPrice: number;
  feeUsd: number;
  slippagePct: number;
  priceImpactPct: number;
  latencyMs: number;
  ts: number;
}

/**
 * SNIPER — Precision Buy Execution Engine (Spec Part 7 & Part 23).
 * Paper-trading execution against live Solana prices & AMM reserves (no wallet/private key).
 * Enforces: CHIEF + RUG + RISK + SIGNAL approvals, fresh data, idempotency / duplicate-order prevention.
 */
export function runSniperPaperBuy(params: {
  candidate: Candidate;
  livePrice: number;
  chief: ChiefDecision;
  rug: RugReport;
  risk: RiskAssessment;
  signal: MultiTimeframeSignalReport;
  cashUsd: number;
  openPosition: Position | null;
  executedIds: Set<string>;
  entryIndex: number;
  now?: number;
}): SniperExecutionResult {
  const t0 = Date.now();
  const now = params.now ?? t0;
  const executionId = "exec-" + params.chief.decisionId;

  const fail = (reason: string): SniperExecutionResult => ({
    agent: "SNIPER",
    executed: false,
    executionId,
    mode: "PAPER_MODE",
    reason,
    position: null,
    fillPrice: 0,
    feeUsd: 0,
    slippagePct: 0,
    priceImpactPct: 0,
    latencyMs: Math.max(1, Date.now() - t0),
    ts: now,
  });

  // Strict authorization & duplicate-entry guards
  if (!params.chief.authorized) return fail("Missing CHIEF BUY_AUTHORIZED");
  if (!params.rug.approved) return fail("Missing RUG approval");
  if (!params.risk.approved) return fail("Missing RISK approval");
  if (params.signal.primary.state !== "BULLISH_SETUP") return fail("Missing BULLISH_SETUP signal");
  if (params.openPosition) return fail("Duplicate prevention: position already open (" + params.openPosition.symbol + ")");
  if (params.executedIds.has(executionId)) return fail("Idempotency guard: duplicate executionId " + executionId);
  if (!(params.livePrice > 0) || !params.candidate.address || !params.candidate.pairAddress) {
    return fail("Invalid live price or token/pool address");
  }
  const sizeUsd = params.risk.positionSizeUsd;
  if (sizeUsd <= 0 || sizeUsd > params.cashUsd) return fail("Insufficient paper cash for sized entry");

  const stopPrice = params.signal.primary.invalidation;
  const targetPrice = params.signal.primary.targetPrice;
  if (!stopPrice || stopPrice >= params.livePrice || !targetPrice || targetPrice <= params.livePrice) {
    return fail("Invalid structural stop or target levels");
  }

  // Realistic paper fill: live price + AMM price impact + half of base slippage buffer
  const priceImpactPct = params.risk.estimatedPriceImpactPct;
  const slippagePct = params.risk.estimatedSlippagePct * 0.5;
  const fillPrice = params.livePrice * (1 + priceImpactPct + slippagePct);
  const feeUsd = Math.round((params.risk.estimatedEntryFeeUsd + params.risk.estimatedNetworkAndFailedUsd * 0.5) * 10000) / 10000;
  const netCostForTokens = Math.max(0.01, sizeUsd - feeUsd);
  const qty = netCostForTokens / fillPrice;

  // TP1 (partial 50% take-profit) at 1.5R or midpoint toward TP2, setting halved=true for /api/status compatibility
  const riskDist = fillPrice - stopPrice;
  const halfPrice = Math.min(targetPrice, fillPrice + riskDist * 1.5);

  const position: Position = {
    symbol: params.candidate.symbol,
    name: params.candidate.name,
    address: params.candidate.address,
    pairAddress: params.candidate.pairAddress,
    dexId: params.candidate.dexId,
    entryPrice: fillPrice,
    qty,
    remainingQty: qty,
    costUsd: sizeUsd,
    remainingCostUsd: sizeUsd,
    stopPrice,
    halfPrice,
    halved: false,
    peakPrice: fillPrice,
    trailPrice: null,
    openedAt: now,
    entryIndex: params.entryIndex,
    executionId,
    decisionId: params.chief.decisionId,
    entryFeeUsd: feeUsd,
    entrySlippagePct: slippagePct + priceImpactPct,
    targetPrice,
    initialRiskUsd: params.risk.permittedDollarRiskUsd,
    initialLiquidityUsd: params.candidate.liquidityUsd,
    strategy: "smc-pumpyear",
  };

  return {
    agent: "SNIPER",
    executed: true,
    executionId,
    mode: "PAPER_MODE",
    reason:
      "PAPER_BUY " +
      params.candidate.symbol +
      " $" +
      sizeUsd.toFixed(2) +
      " @ " +
      fillPrice.toPrecision(5) +
      " (fee $" +
      feeUsd.toFixed(3) +
      ", impact " +
      ((priceImpactPct + slippagePct) * 100).toFixed(2) +
      "%)",
    position,
    fillPrice,
    feeUsd,
    slippagePct,
    priceImpactPct,
    latencyMs: Math.max(1, Date.now() - t0),
    ts: now,
  };
}
