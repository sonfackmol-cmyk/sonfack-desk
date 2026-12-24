import type { Candidate, Position } from "../types.ts";

export interface RiskConfig {
  initialCapitalUsd: number;
  riskPerTradePct: number; // Spec: 0.25%..0.5% (default 0.005)
  maxDailyLossPct: number; // Spec: 2% (0.02)
  maxSimultaneousPositions: number; // Spec: 1
  maxConsecutiveLosses: number; // Spec: 3
  leverageEnabled: false;
  martingaleEnabled: false;
  autoRiskEscalationEnabled: false;
  entryFeePct: number; // DEX LP fee e.g. 0.0025 (0.25%)
  exitFeePct: number; // DEX LP fee e.g. 0.0025 (0.25%)
  networkFeeRoundTripUsd: number; // Solana base + priority fee round-trip (~$0.015)
  expectedFailedTxCostUsd: number; // Expected failed-tx amortization (~$0.005)
  baseSlippagePct: number; // Base slippage buffer (0.004 = 0.4%)
  maxSlippagePlusImpactPct: number; // Reject if one-way impact + slippage > 3.5%
  minViablePositionUsd: number; // Minimum economically viable trade size ($2.00)
  maxPositionCashFraction: number; // Never deploy > 95% of cash on one spot trade
}

function clampRiskPct(raw: number): number {
  if (!Number.isFinite(raw)) return 0.005;
  return Math.max(0.0025, Math.min(0.005, raw));
}

export const DEFAULT_RISK_CONFIG: RiskConfig = {
  initialCapitalUsd: 100,
  riskPerTradePct: clampRiskPct(Number(process.env.RISK_PER_TRADE_PCT ?? 0.005)),
  maxDailyLossPct: 0.02,
  maxSimultaneousPositions: 1,
  maxConsecutiveLosses: 3,
  leverageEnabled: false,
  martingaleEnabled: false,
  autoRiskEscalationEnabled: false,
  entryFeePct: 0.0025,
  exitFeePct: 0.0025,
  networkFeeRoundTripUsd: 0.015,
  expectedFailedTxCostUsd: 0.005,
  baseSlippagePct: 0.004,
  maxSlippagePlusImpactPct: 0.035,
  minViablePositionUsd: 2.0,
  maxPositionCashFraction: 0.95,
};

export interface RiskInput {
  candidate: Candidate;
  entryPrice: number;
  stopPrice: number;
  targetPrice: number;
  equityUsd: number;
  cashUsd: number;
  openPosition: Position | null;
  dailyStartEquityUsd: number;
  dailyRealizedPnlUsd: number;
  consecutiveLosses: number;
  emergencyMode: boolean;
  cooldownUntil: number;
  now?: number;
  /** Manual (Grok) mode: the 2% daily max-loss limit is disabled (owner request 2026-12-23). */
  ignoreDailyLossLimit?: boolean;
}

export interface RiskAssessment {
  agent: "RISK";
  status: "RISK_APPROVED" | "RISK_REJECTED";
  approved: boolean;
  vetoReason: string | null;
  permittedDollarRiskUsd: number;
  structuralStopPct: number;
  effectiveStopDistancePct: number;
  estimatedEntryFeeUsd: number;
  estimatedExitFeeUsd: number;
  estimatedNetworkAndFailedUsd: number;
  estimatedPriceImpactPct: number;
  estimatedSlippagePct: number;
  positionSizeUsd: number;
  executionQualityScore: number; // 0..15 for CHIEF
  dailyLossPct: number;
  consecutiveLosses: number;
  processingMs: number;
  ts: number;
}

/**
 * RISK — Independent Financial Guardian (Spec Part 8 & Part 21).
 * Position Size = (Permitted Dollar Risk - Fixed Network/Failed Costs) / Effective Stop Distance.
 * Important $100 constraint: if minimum economically viable position exceeds permitted risk, REJECT.
 * Never increase risk limits to force a trade.
 */
export function runRisk(input: RiskInput, cfg: RiskConfig = DEFAULT_RISK_CONFIG): RiskAssessment {
  const t0 = Date.now();
  const now = input.now ?? t0;
  const dailyBase = Math.max(1, input.dailyStartEquityUsd || cfg.initialCapitalUsd);
  const dailyLossUsd = Math.max(0, dailyBase - input.equityUsd);
  const dailyLossPct = dailyLossUsd / dailyBase;
  const permittedDollarRiskUsd = Math.max(0, input.equityUsd * cfg.riskPerTradePct);
  const fixedCostsUsd = cfg.networkFeeRoundTripUsd + cfg.expectedFailedTxCostUsd;

  const reject = (reason: string, extra?: Partial<RiskAssessment>): RiskAssessment => ({
    agent: "RISK",
    status: "RISK_REJECTED",
    approved: false,
    vetoReason: reason,
    permittedDollarRiskUsd,
    structuralStopPct: extra?.structuralStopPct ?? 0,
    effectiveStopDistancePct: extra?.effectiveStopDistancePct ?? 0,
    estimatedEntryFeeUsd: extra?.estimatedEntryFeeUsd ?? 0,
    estimatedExitFeeUsd: extra?.estimatedExitFeeUsd ?? 0,
    estimatedNetworkAndFailedUsd: fixedCostsUsd,
    estimatedPriceImpactPct: extra?.estimatedPriceImpactPct ?? 0,
    estimatedSlippagePct: cfg.baseSlippagePct,
    positionSizeUsd: 0,
    executionQualityScore: 0,
    dailyLossPct,
    consecutiveLosses: input.consecutiveLosses,
    processingMs: Math.max(1, Date.now() - t0),
    ts: now,
  });

  if (input.emergencyMode) {
    return reject("RISK_REJECTED: emergency kill switch active");
  }
  if (now < input.cooldownUntil) {
    return reject("RISK_REJECTED: post-loss cooldown active (" + Math.ceil((input.cooldownUntil - now) / 1000) + "s)");
  }
  if (input.openPosition && cfg.maxSimultaneousPositions <= 1) {
    return reject("RISK_REJECTED: max simultaneous positions (1) already open (" + input.openPosition.symbol + ")");
  }
  if (dailyLossPct >= cfg.maxDailyLossPct && !input.ignoreDailyLossLimit) {
    return reject(
      "RISK_REJECTED: max daily loss 2% reached (" + (dailyLossPct * 100).toFixed(2) + "%)",
    );
  }
  if (input.consecutiveLosses >= cfg.maxConsecutiveLosses) {
    return reject(
      "RISK_REJECTED: max consecutive losses (" + cfg.maxConsecutiveLosses + ") reached",
    );
  }
  if (!(input.entryPrice > 0) || !(input.stopPrice > 0) || input.stopPrice >= input.entryPrice) {
    return reject("RISK_REJECTED: invalid structural stop-loss level");
  }
  if (permittedDollarRiskUsd <= fixedCostsUsd) {
    return reject("RISK_REJECTED: permitted dollar risk ($" + permittedDollarRiskUsd.toFixed(2) + ") <= fixed tx costs");
  }

  const structuralStopPct = (input.entryPrice - input.stopPrice) / input.entryPrice;
  if (structuralStopPct > 0.25) {
    return reject("RISK_REJECTED: structural stop too far away (" + (structuralStopPct * 100).toFixed(1) + "%)", {
      structuralStopPct,
    });
  }

  // Estimate AMM price impact using constant-product half-liquidity
  const poolSideUsd = Math.max(1, input.candidate.liquidityUsd / 2);
  const preliminarySize = Math.min(
    input.cashUsd * cfg.maxPositionCashFraction,
    (permittedDollarRiskUsd - fixedCostsUsd) / Math.max(0.005, structuralStopPct + cfg.entryFeePct + cfg.exitFeePct + cfg.baseSlippagePct * 2),
  );
  const estimatedPriceImpactPct = input.candidate.liquidityUsd > 0 ? preliminarySize / (poolSideUsd + preliminarySize) : 1;
  const oneWaySlippageImpact = cfg.baseSlippagePct + estimatedPriceImpactPct;

  if (oneWaySlippageImpact > cfg.maxSlippagePlusImpactPct) {
    return reject(
      "RISK_REJECTED: price impact + slippage " + (oneWaySlippageImpact * 100).toFixed(2) + "% > " + (cfg.maxSlippagePlusImpactPct * 100).toFixed(1) + "%",
      { structuralStopPct, estimatedPriceImpactPct },
    );
  }

  // Effective stop distance includes structural stop + round-trip fees + round-trip slippage + price impact
  const effectiveStopDistancePct =
    structuralStopPct + cfg.entryFeePct + cfg.exitFeePct + cfg.baseSlippagePct * 2 + estimatedPriceImpactPct * 2;

  const rawSizeUsd = (permittedDollarRiskUsd - fixedCostsUsd) / effectiveStopDistancePct;
  const positionSizeUsd = Math.round(Math.min(rawSizeUsd, input.cashUsd * cfg.maxPositionCashFraction) * 100) / 100;

  // Important $100 constraint (Part 8): if minimum economically viable position exceeds permitted risk, REJECT.
  if (positionSizeUsd < cfg.minViablePositionUsd) {
    return reject(
      "RISK_REJECTED: sized position $" +
        positionSizeUsd.toFixed(2) +
        " < min viable $" +
        cfg.minViablePositionUsd.toFixed(2) +
        " (risk cap " +
        (cfg.riskPerTradePct * 100).toFixed(2) +
        "%, eff stop " +
        (effectiveStopDistancePct * 100).toFixed(1) +
        "%)",
      { structuralStopPct, effectiveStopDistancePct, estimatedPriceImpactPct },
    );
  }

  if (positionSizeUsd > input.cashUsd) {
    return reject("RISK_REJECTED: insufficient available cash ($" + input.cashUsd.toFixed(2) + ")", {
      structuralStopPct,
      effectiveStopDistancePct,
      estimatedPriceImpactPct,
    });
  }

  // Check net expected return > execution costs
  const estimatedEntryFeeUsd = positionSizeUsd * cfg.entryFeePct;
  const estimatedExitFeeUsd = positionSizeUsd * cfg.exitFeePct;
  const totalEstCostUsd = estimatedEntryFeeUsd + estimatedExitFeeUsd + fixedCostsUsd + positionSizeUsd * (cfg.baseSlippagePct * 2 + estimatedPriceImpactPct * 2);
  const grossRewardUsd =
    input.targetPrice > input.entryPrice
      ? positionSizeUsd * ((input.targetPrice - input.entryPrice) / input.entryPrice)
      : 0;
  if (grossRewardUsd <= totalEstCostUsd * 1.5) {
    return reject(
      "RISK_REJECTED: expected reward ($" + grossRewardUsd.toFixed(2) + ") does not justify execution costs ($" + totalEstCostUsd.toFixed(2) + ")",
      { structuralStopPct, effectiveStopDistancePct, estimatedPriceImpactPct, estimatedEntryFeeUsd, estimatedExitFeeUsd },
    );
  }

  // Execution quality score (0..15 for CHIEF)
  let executionQualityScore = 15;
  if (estimatedPriceImpactPct > 0.015) executionQualityScore -= 5;
  else if (estimatedPriceImpactPct > 0.005) executionQualityScore -= 2;
  if (input.candidate.liquidityUsd < 5000) executionQualityScore -= 3;
  if (totalEstCostUsd / positionSizeUsd > 0.025) executionQualityScore -= 3;
  executionQualityScore = Math.max(0, Math.min(15, executionQualityScore));

  return {
    agent: "RISK",
    status: "RISK_APPROVED",
    approved: true,
    vetoReason: null,
    permittedDollarRiskUsd,
    structuralStopPct,
    effectiveStopDistancePct,
    estimatedEntryFeeUsd,
    estimatedExitFeeUsd,
    estimatedNetworkAndFailedUsd: fixedCostsUsd,
    estimatedPriceImpactPct,
    estimatedSlippagePct: cfg.baseSlippagePct,
    positionSizeUsd,
    executionQualityScore,
    dailyLossPct,
    consecutiveLosses: input.consecutiveLosses,
    processingMs: Math.max(1, Date.now() - t0),
    ts: now,
  };
}
