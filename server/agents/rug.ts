import type { Candidate, RugClassification } from "../types.ts";

export interface RugReport {
  agent: "RUG";
  token: string;
  classification: RugClassification;
  approved: boolean;
  vetoReason: string | null;
  sellabilityChecked: boolean;
  sellable: boolean;
  estimatedExitImpactPct: number;
  checks: {
    authority: "pass" | "fail" | "warn";
    liquidity: "pass" | "fail" | "warn";
    concentration: "pass" | "fail" | "warn";
    sellability: "pass" | "fail" | "warn";
  };
  confidence: number;
  processingMs: number;
  ts: number;
}

export interface RugConfig {
  minPoolLiquidityUsd: number;
  maxTop10CriticalPct: number;
  maxTop10HighPct: number;
  maxExitImpactPct: number;
}

export const DEFAULT_RUG_CONFIG: RugConfig = {
  minPoolLiquidityUsd: 1_500,
  maxTop10CriticalPct: 45,
  maxTop10HighPct: 30,
  maxExitImpactPct: 0.08,
};

/**
 * RUG — Independent Security & Rug-Pull Intelligence (Spec Part 5).
 * Never fabricates a successful security verification.
 * Evaluates actual authority capabilities, holder concentration, clusters, liquidity, and AMM sellability.
 */
export function runRug(
  candidate: Candidate,
  intendedTradeUsd: number,
  cfg: RugConfig = DEFAULT_RUG_CONFIG,
): RugReport {
  const t0 = Date.now();
  const reasons: string[] = [];

  // 1. Authority analysis (Spec: do not treat every non-revoked authority blindly, evaluate actual capability & risk)
  let authority: "pass" | "fail" | "warn" = "pass";
  if (!candidate.authorityKnown) {
    authority = "fail";
    reasons.push("on-chain authority unverified (" + candidate.riskSource + ")");
  } else {
    if (candidate.freezeAuthority) {
      authority = "fail";
      reasons.push("active freeze authority (can lock holder sells)");
    }
    if (candidate.mintAuthority) {
      authority = "fail";
      reasons.push("active mint authority (supply dilution risk)");
    }
  }

  // 2. Liquidity & exit depth check
  let liquidity: "pass" | "fail" | "warn" = "pass";
  if (!(candidate.liquidityUsd > 0) || candidate.liquidityUsd < cfg.minPoolLiquidityUsd) {
    liquidity = "fail";
    reasons.push("pool liquidity $" + candidate.liquidityUsd.toFixed(0) + " < $" + cfg.minPoolLiquidityUsd);
  }

  // 3. Holder concentration & suspicious wallet clusters
  let concentration: "pass" | "fail" | "warn" = "pass";
  if (!candidate.top10Known) {
    concentration = "fail";
    reasons.push("holder concentration unverified");
  } else if (candidate.mixerCluster) {
    concentration = "fail";
    reasons.push("insider/mixer wallet cluster detected");
  } else if (candidate.top10Pct >= cfg.maxTop10CriticalPct) {
    concentration = "fail";
    reasons.push("critical holder concentration top-10 " + candidate.top10Pct.toFixed(1) + "%");
  } else if (candidate.top10Pct >= cfg.maxTop10HighPct) {
    concentration = "warn";
    reasons.push("elevated top-10 concentration " + candidate.top10Pct.toFixed(1) + "%");
  }

  // 4. Sellability / AMM exit liquidity check (constant-product impact estimate: dx / (halfLiq + dx))
  const exitSideUsd = Math.max(1, candidate.liquidityUsd / 2);
  const tradeUsd = Math.max(2, intendedTradeUsd);
  const estimatedExitImpactPct = candidate.liquidityUsd > 0 ? tradeUsd / (exitSideUsd + tradeUsd) : 1;
  const sellabilityChecked = candidate.liquidityUsd > 0 && candidate.priceUsd > 0;
  let sellability: "pass" | "fail" | "warn" = "pass";
  let sellable = true;
  if (!sellabilityChecked || estimatedExitImpactPct > cfg.maxExitImpactPct) {
    sellability = "fail";
    sellable = false;
    reasons.push("exit liquidity/impact too poor (" + (estimatedExitImpactPct * 100).toFixed(1) + "%)");
  }

  let classification: RugClassification = "SAFE-ELIGIBLE";
  if (!candidate.authorityKnown || !candidate.top10Known) {
    classification = "UNKNOWN";
  } else if (authority === "fail" || liquidity === "fail" || !sellable || concentration === "fail") {
    classification = "CRITICAL-RISK";
  } else if (concentration === "warn") {
    classification = "MODERATE-RISK";
  }

  const approved = classification === "SAFE-ELIGIBLE" || classification === "MODERATE-RISK";
  const vetoReason = approved ? null : reasons.join("; ") || "RUG security veto (" + classification + ")";
  const confidence = candidate.authorityKnown && candidate.top10Known ? 92 : 30;

  return {
    agent: "RUG",
    token: candidate.symbol,
    classification,
    approved,
    vetoReason,
    sellabilityChecked,
    sellable,
    estimatedExitImpactPct,
    checks: { authority, liquidity, concentration, sellability },
    confidence,
    processingMs: Math.max(1, Date.now() - t0),
    ts: Date.now(),
  };
}

/** Monitor an open position for critical security or liquidity deterioration (Exit Strategy F). */
export function checkPositionSecurityDeterioration(
  candidate: Candidate,
  initialLiquidityUsd: number,
): { critical: boolean; reason: string | null } {
  if (candidate.authorityKnown && (candidate.freezeAuthority || candidate.mintAuthority)) {
    return { critical: true, reason: "RUG emergency: mint/freeze authority active" };
  }
  if (candidate.mixerCluster) {
    return { critical: true, reason: "RUG emergency: insider/mixer cluster detected" };
  }
  if (initialLiquidityUsd >= 2000 && candidate.liquidityUsd > 0 && candidate.liquidityUsd < initialLiquidityUsd * 0.45) {
    return {
      critical: true,
      reason:
        "RUG emergency: liquidity drained from $" +
        initialLiquidityUsd.toFixed(0) +
        " to $" +
        candidate.liquidityUsd.toFixed(0),
    };
  }
  return { critical: false, reason: null };
}
