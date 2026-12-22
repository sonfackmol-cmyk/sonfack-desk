import type { Candidate, DeskEvent, Position } from "../types.ts";
import type { SmcAnalysis } from "../smc.ts";
import { checkPositionSecurityDeterioration } from "./rug.ts";

export interface ExitConfig {
  trailingActivationProfitPct: number; // Activate trail after +10% or TP1 hit
  trailingDistancePct: number; // Trail 8% below peak once active (never worse than break-even after TP1)
  maxHoldMs: number; // Strategy E: 45 min time-based exit if scalp stalls
  stallMaxPnlPct: number; // Stalled if net PnL < +2% after maxHoldMs
  exitFeePct: number;
  exitNetworkFeeUsd: number;
  exitBaseSlippagePct: number;
  maxDailyLossPct: number;
}

export const DEFAULT_EXIT_CONFIG: ExitConfig = {
  trailingActivationProfitPct: 0.1,
  trailingDistancePct: 0.08,
  maxHoldMs: 45 * 60_000,
  stallMaxPnlPct: 0.02,
  exitFeePct: 0.0025,
  exitNetworkFeeUsd: 0.008,
  exitBaseSlippagePct: 0.004,
  maxDailyLossPct: 0.02,
};

export type ExitAction =
  | { kind: "HOLD"; updatedPeakPrice: number; updatedTrailPrice: number | null }
  | {
      kind: "PARTIAL_TP";
      fraction: number;
      fillPrice: number;
      feeUsd: number;
      reason: string;
      eventType: "half_exit";
      updatedPeakPrice: number;
      updatedTrailPrice: number;
    }
  | {
      kind: "CLOSE_ALL";
      strategy: "A_STOP" | "B_TP" | "C_BEARISH_MSS" | "D_TRAIL" | "E_TIME" | "F_EMERGENCY";
      tradeSide: "STOP" | "TRAIL" | "SELL";
      eventType: DeskEvent["type"];
      fillPrice: number;
      feeUsd: number;
      reason: string;
    };

/**
 * EXIT — Autonomous Sell & Position Management (Spec Part 9 & Part 14).
 * Implements all 6 Exit Strategies (A..F) on spot long positions (never opens a short).
 * Seamlessly manages restored positions from the previous strategy without fabricating closes.
 */
export function evaluateExit(params: {
  position: Position;
  livePrice: number;
  candidate: Candidate | null;
  smc: SmcAnalysis | null;
  equityUsd: number;
  dailyStartEquityUsd: number;
  now?: number;
  cfg?: ExitConfig;
}): ExitAction {
  const cfg = params.cfg ?? DEFAULT_EXIT_CONFIG;
  const now = params.now ?? Date.now();
  const pos = params.position;
  const price = params.livePrice;

  if (!(price > 0)) {
    return { kind: "HOLD", updatedPeakPrice: pos.peakPrice, updatedTrailPrice: pos.trailPrice };
  }

  const peakPrice = Math.max(pos.peakPrice, price);
  const liqUsd = params.candidate?.liquidityUsd ?? pos.initialLiquidityUsd ?? 0;
  const estExitNotional = pos.remainingQty * price;
  const impactPct = liqUsd > 0 ? Math.min(0.05, estExitNotional / (liqUsd / 2 + estExitNotional)) : 0.004;
  const sellFillPrice = price * (1 - cfg.exitBaseSlippagePct * 0.5 - impactPct);
  const calcFee = (notional: number) => Math.round((notional * cfg.exitFeePct + cfg.exitNetworkFeeUsd) * 10000) / 10000;

  // Strategy F — Emergency security, liquidity drain, or daily risk protection (2% daily loss)
  if (params.candidate) {
    const sec = checkPositionSecurityDeterioration(params.candidate, pos.initialLiquidityUsd ?? 0);
    if (sec.critical) {
      return {
        kind: "CLOSE_ALL",
        strategy: "F_EMERGENCY",
        tradeSide: "STOP",
        eventType: "emergency_exit",
        fillPrice: sellFillPrice,
        feeUsd: calcFee(estExitNotional),
        reason: sec.reason ?? "Emergency security exit",
      };
    }
  }
  const dailyBase = Math.max(1, params.dailyStartEquityUsd || 100);
  const dailyLossPct = Math.max(0, dailyBase - params.equityUsd) / dailyBase;
  if (dailyLossPct >= cfg.maxDailyLossPct && price < pos.entryPrice) {
    return {
      kind: "CLOSE_ALL",
      strategy: "F_EMERGENCY",
      tradeSide: "STOP",
      eventType: "emergency_exit",
      fillPrice: sellFillPrice,
      feeUsd: calcFee(estExitNotional),
      reason: "Daily 2% risk protection hit (" + (dailyLossPct * 100).toFixed(2) + "%)",
    };
  }

  // Strategy A — Structural stop-loss (never increased beyond original max permitted loss)
  if (price <= pos.stopPrice) {
    return {
      kind: "CLOSE_ALL",
      strategy: "A_STOP",
      tradeSide: "STOP",
      eventType: "stop_exit",
      fillPrice: sellFillPrice,
      feeUsd: calcFee(estExitNotional),
      reason: "Strategy A structural stop-loss hit @ " + price.toPrecision(5),
    };
  }

  // Strategy B (TP1 partial 50%) — locks profit & activates trailing protection
  if (!pos.halved && pos.halfPrice > 0 && price >= pos.halfPrice) {
    const halfNotional = estExitNotional * 0.5;
    const nextTrail = Math.max(pos.entryPrice, peakPrice * (1 - cfg.trailingDistancePct));
    return {
      kind: "PARTIAL_TP",
      fraction: 0.5,
      fillPrice: sellFillPrice,
      feeUsd: calcFee(halfNotional),
      reason: "Strategy B TP1 partial 50% @ " + price.toPrecision(5) + "; trailing stop armed",
      eventType: "half_exit",
      updatedPeakPrice: peakPrice,
      updatedTrailPrice: nextTrail,
    };
  }

  // Strategy B (Full TP2 target)
  if (pos.targetPrice && pos.targetPrice > pos.entryPrice && price >= pos.targetPrice) {
    return {
      kind: "CLOSE_ALL",
      strategy: "B_TP",
      tradeSide: "SELL",
      eventType: "tp_exit",
      fillPrice: sellFillPrice,
      feeUsd: calcFee(estExitNotional),
      reason: "Strategy B full take-profit target reached @ " + price.toPrecision(5),
    };
  }

  // Strategy D — Trailing stop (activates after profit threshold or TP1; never increases original max loss)
  let nextTrail = pos.trailPrice;
  const gainFromEntry = (peakPrice - pos.entryPrice) / Math.max(1e-12, pos.entryPrice);
  if (pos.halved || gainFromEntry >= cfg.trailingActivationProfitPct) {
    const candidateTrail = Math.max(pos.stopPrice, peakPrice * (1 - cfg.trailingDistancePct));
    const floor = pos.halved ? pos.entryPrice : pos.stopPrice;
    const computed = Math.max(floor, candidateTrail);
    nextTrail = nextTrail == null ? computed : Math.max(nextTrail, computed);
    if (price <= nextTrail) {
      return {
        kind: "CLOSE_ALL",
        strategy: "D_TRAIL",
        tradeSide: "TRAIL",
        eventType: "trail_exit",
        fillPrice: sellFillPrice,
        feeUsd: calcFee(estExitNotional),
        reason: "Strategy D trailing stop hit @ " + price.toPrecision(5) + " (peak " + peakPrice.toPrecision(5) + ")",
      };
    }
  }

  // Strategy C — Bearish MSS on closed candles (close long; never open short)
  if (params.smc?.bearishMssConfirmed && now - pos.openedAt >= 120_000) {
    return {
      kind: "CLOSE_ALL",
      strategy: "C_BEARISH_MSS",
      tradeSide: "SELL",
      eventType: "mss_exit",
      fillPrice: sellFillPrice,
      feeUsd: calcFee(estExitNotional),
      reason: "Strategy C bearish MSS confirmed on closed candles @ " + price.toPrecision(5),
    };
  }

  // Strategy E — Time-based exit (scalp did not develop within holding window)
  const heldMs = now - pos.openedAt;
  const curPnlPct = (price - pos.entryPrice) / Math.max(1e-12, pos.entryPrice);
  if (heldMs >= cfg.maxHoldMs && curPnlPct < cfg.stallMaxPnlPct) {
    return {
      kind: "CLOSE_ALL",
      strategy: "E_TIME",
      tradeSide: "SELL",
      eventType: "time_exit",
      fillPrice: sellFillPrice,
      feeUsd: calcFee(estExitNotional),
      reason:
        "Strategy E time-based exit after " +
        Math.round(heldMs / 60_000) +
        "m (PnL " +
        (curPnlPct * 100).toFixed(1) +
        "%)",
    };
  }

  return { kind: "HOLD", updatedPeakPrice: peakPrice, updatedTrailPrice: nextTrail };
}
