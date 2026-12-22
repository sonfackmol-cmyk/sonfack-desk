import type { Candidate, ChiefDecisionState } from "../types.ts";
import type { ScoutReport } from "./scout.ts";
import type { RugReport } from "./rug.ts";
import type { WhaleReport } from "./whale.ts";
import type { ShillReport } from "./shill.ts";
import type { MultiTimeframeSignalReport } from "./signal.ts";
import type { RiskAssessment } from "./risk.ts";

export interface ChiefScoreBreakdown {
  scoutMarketQuality: number; // 0..10
  signalLiquidityStructure: number; // 0..25
  signalMss: number; // 0..15
  signalFvg: number; // 0..10
  signalVolume: number; // 0..10
  whale: number; // 0..10
  shill: number; // 0..5
  executionQuality: number; // 0..15
  total: number; // 0..100
}

export interface ChiefDecision {
  agent: "CHIEF";
  decisionId: string;
  tokenAddress: string;
  marketAddress: string;
  symbol: string;
  state: ChiefDecisionState;
  authorized: boolean;
  classification: "STRONG_CANDIDATE" | "WAIT_CONFIRMATION" | "REJECT_OR_WAIT";
  score: ChiefScoreBreakdown;
  explanation: string;
  processingMs: number;
  ts: number;
}

/**
 * CHIEF — Central Commander & 100-Point Opportunity Scorer (Spec Part 3 & Part 15).
 * Mandatory authority structure:
 * - RUG has an independent security veto (cannot be overridden by CHIEF).
 * - RISK has an independent financial veto (cannot be overridden by CHIEF).
 * - Score 85..100: Strong candidate; 75..84: Wait for confirmation; <75: Reject or wait.
 */
export function runChief(params: {
  candidate: Candidate;
  scout: ScoutReport;
  rug: RugReport;
  whale: WhaleReport;
  shill: ShillReport;
  signal: MultiTimeframeSignalReport;
  risk: RiskAssessment;
  dataFresh: boolean;
  emergencyMode: boolean;
}): ChiefDecision {
  const t0 = Date.now();
  const { candidate, scout, rug, whale, shill, signal, risk, dataFresh, emergencyMode } = params;
  const sig = signal.primary;

  const score: ChiefScoreBreakdown = {
    scoutMarketQuality: Math.max(0, Math.min(10, scout.chiefScore)),
    signalLiquidityStructure: Math.max(0, Math.min(25, sig.scoreLiquidityStructure)),
    signalMss: Math.max(0, Math.min(15, sig.scoreMss)),
    signalFvg: Math.max(0, Math.min(10, sig.scoreFvg)),
    signalVolume: Math.max(0, Math.min(10, sig.scoreVolume)),
    whale: Math.max(0, Math.min(10, whale.chiefScore)),
    shill: Math.max(0, Math.min(5, shill.chiefScore)),
    executionQuality: Math.max(0, Math.min(15, risk.executionQualityScore)),
    total: 0,
  };
  score.total =
    score.scoutMarketQuality +
    score.signalLiquidityStructure +
    score.signalMss +
    score.signalFvg +
    score.signalVolume +
    score.whale +
    score.shill +
    score.executionQuality;

  const classification: ChiefDecision["classification"] =
    score.total >= 85 ? "STRONG_CANDIDATE" : score.total >= 75 ? "WAIT_CONFIRMATION" : "REJECT_OR_WAIT";

  const decisionId = "dec-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);

  if (emergencyMode) {
    return {
      agent: "CHIEF",
      decisionId,
      tokenAddress: candidate.address,
      marketAddress: candidate.pairAddress,
      symbol: candidate.symbol,
      state: "EMERGENCY_MODE",
      authorized: false,
      classification,
      score,
      explanation: "Emergency protection active; new entries halted.",
      processingMs: Math.max(1, Date.now() - t0),
      ts: Date.now(),
    };
  }

  if (!dataFresh) {
    return {
      agent: "CHIEF",
      decisionId,
      tokenAddress: candidate.address,
      marketAddress: candidate.pairAddress,
      symbol: candidate.symbol,
      state: "BUY_REJECTED",
      authorized: false,
      classification,
      score,
      explanation: "Market data stale; entry blocked until fresh live print.",
      processingMs: Math.max(1, Date.now() - t0),
      ts: Date.now(),
    };
  }

  // Mandatory independent vetoes: even a score of 100 cannot override RUG or RISK.
  if (!rug.approved) {
    return {
      agent: "CHIEF",
      decisionId,
      tokenAddress: candidate.address,
      marketAddress: candidate.pairAddress,
      symbol: candidate.symbol,
      state: "BUY_REJECTED",
      authorized: false,
      classification,
      score,
      explanation: "RUG veto (" + rug.classification + "): " + (rug.vetoReason ?? "security failed"),
      processingMs: Math.max(1, Date.now() - t0),
      ts: Date.now(),
    };
  }

  if (!risk.approved) {
    return {
      agent: "CHIEF",
      decisionId,
      tokenAddress: candidate.address,
      marketAddress: candidate.pairAddress,
      symbol: candidate.symbol,
      state: "BUY_REJECTED",
      authorized: false,
      classification,
      score,
      explanation: risk.vetoReason ?? "RISK_REJECTED",
      processingMs: Math.max(1, Date.now() - t0),
      ts: Date.now(),
    };
  }

  if (sig.state !== "BULLISH_SETUP" || !signal.mtfAligned) {
    return {
      agent: "CHIEF",
      decisionId,
      tokenAddress: candidate.address,
      marketAddress: candidate.pairAddress,
      symbol: candidate.symbol,
      state: sig.state === "WAIT" ? "AWAITING_APPROVAL" : "WAITING",
      authorized: false,
      classification,
      score,
      explanation: "Score " + score.total + "/100 · SMC incomplete (" + sig.summary + ")",
      processingMs: Math.max(1, Date.now() - t0),
      ts: Date.now(),
    };
  }

  if (score.total < 85) {
    return {
      agent: "CHIEF",
      decisionId,
      tokenAddress: candidate.address,
      marketAddress: candidate.pairAddress,
      symbol: candidate.symbol,
      state: score.total >= 75 ? "AWAITING_APPROVAL" : "BUY_REJECTED",
      authorized: false,
      classification,
      score,
      explanation:
        "Score " + score.total + "/100 < 85 threshold (" + (score.total >= 75 ? "wait for confirmation" : "rejected") + ")",
      processingMs: Math.max(1, Date.now() - t0),
      ts: Date.now(),
    };
  }

  return {
    agent: "CHIEF",
    decisionId,
    tokenAddress: candidate.address,
    marketAddress: candidate.pairAddress,
    symbol: candidate.symbol,
    state: "BUY_AUTHORIZED",
    authorized: true,
    classification: "STRONG_CANDIDATE",
    score,
    explanation:
      "BUY_AUTHORIZED " +
      candidate.symbol +
      " (" +
      score.total +
      "/100) · RUG " +
      rug.classification +
      " · RISK $" +
      risk.positionSizeUsd.toFixed(2) +
      " · " +
      sig.summary,
    processingMs: Math.max(1, Date.now() - t0),
    ts: Date.now(),
  };
}
