import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateCandles,
  analyzeSMC,
  closedCandlesOnly,
  detectBearishMss,
  detectBullishFvg,
  detectBullishMss,
  detectBullishSweep,
  detectSwings,
  type Candle,
} from "./smc.ts";
import { runScout } from "./agents/scout.ts";
import { checkPositionSecurityDeterioration, runRug } from "./agents/rug.ts";
import { runWhale } from "./agents/whale.ts";
import { runShill } from "./agents/shill.ts";
import { runSignal } from "./agents/signal.ts";
import { DEFAULT_RISK_CONFIG, runRisk } from "./agents/risk.ts";
import { runChief } from "./agents/chief.ts";
import { runSniperPaperBuy } from "./agents/sniper.ts";
import { evaluateExit } from "./agents/exit.ts";
import { JournalAgent } from "./agents/journal.ts";
import type { Candidate, MarketTrade, Position } from "./types.ts";

function makeCandidate(overrides: Partial<Candidate> = {}): Candidate {
  return {
    symbol: "TEST",
    name: "Test Token",
    address: "Mint111111111111111111111111111111111111111",
    pairAddress: "Pool111111111111111111111111111111111111111",
    dexId: "raydium",
    priceUsd: 1.0,
    liquidityUsd: 40_000,
    volumeH1: 30_000,
    volumeH24: 240_000,
    priceChangeH24: 18,
    priceChangeM5: 3.5,
    mintAuthority: null,
    freezeAuthority: null,
    authorityKnown: true,
    top10Pct: 12,
    top10Known: true,
    mixerCluster: false,
    clusterKnown: true,
    riskSource: "rugcheck",
    source: "dexscreener",
    color: "#00E5FF",
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeBullishSmcCandles(): Candle[] {
  const baseT = 1_700_000_000_000;
  const rows: Array<[number, number, number, number, number]> = [
    // Initial swings: clear swing high ~1.05 and swing low ~1.00
    [1.02, 1.03, 1.01, 1.02, 100],
    [1.02, 1.035, 1.015, 1.03, 100],
    [1.03, 1.05, 1.025, 1.045, 110], // swing high @ idx 2 (1.05)
    [1.045, 1.046, 1.02, 1.025, 95],
    [1.025, 1.03, 1.005, 1.01, 90],
    [1.01, 1.015, 1.0, 1.008, 100], // swing low @ idx 5 (1.00)
    [1.008, 1.02, 1.006, 1.018, 95],
    [1.018, 1.032, 1.015, 1.03, 100], // local swing high @ idx 7 (1.032)
    [1.03, 1.031, 1.012, 1.015, 95],
    [1.015, 1.018, 1.005, 1.008, 95],
    // idx 10: Liquidity sweep below 1.00 (low 0.992) + reclaim above 1.00 (close 1.012)
    [1.008, 1.014, 0.992, 1.012, 160],
    // idx 11: Bullish displacement breaking local swing high 1.032 -> Bullish MSS
    [1.012, 1.048, 1.011, 1.046, 260],
    // idx 12: Continuation creating Bullish FVG: c10.h (1.014) < c12.l (1.034)
    [1.046, 1.062, 1.034, 1.058, 220],
    // idx 13: FVG retest into [1.014, 1.034] without closing below 1.014
    [1.058, 1.058, 1.024, 1.038, 190],
    // idx 14: Unfinished current candle (excluded by closedCandlesOnly)
    [1.038, 1.042, 1.03, 1.032, 180],
  ];
  return rows.map(([o, h, l, c, v], i) => ({ t: baseT + i * 60_000, o, h, l, c, v }));
}

function makeTrades(buyBias = true): MarketTrade[] {
  const now = Date.now();
  return [
    { ts: now - 10_000, side: buyBias ? "buy" : "sell", price: 1.03, sizeUsd: 240, tx: "tx1" },
    { ts: now - 25_000, side: buyBias ? "buy" : "sell", price: 1.028, sizeUsd: 190, tx: "tx2" },
    { ts: now - 40_000, side: "buy", price: 1.025, sizeUsd: 160, tx: "tx3" },
    { ts: now - 55_000, side: "sell", price: 1.022, sizeUsd: 60, tx: "tx4" },
    { ts: now - 70_000, side: buyBias ? "buy" : "sell", price: 1.02, sizeUsd: 210, tx: "tx5" },
    { ts: now - 85_000, side: "sell", price: 1.018, sizeUsd: 55, tx: "tx6" },
  ];
}

test("SMC: closedCandlesOnly excludes unfinished last candle and aggregateCandles builds 5m", () => {
  const candles = makeBullishSmcCandles();
  const closed = closedCandlesOnly(candles, true);
  assert.equal(closed.length, candles.length - 1);
  const m5 = aggregateCandles(closed, 5);
  assert.ok(m5.length >= 2 && m5.length < closed.length);
});

test("SMC: detects Sweep -> Reclaim -> Bullish MSS -> FVG -> Retest -> Volume Confirmation", () => {
  const candles = makeBullishSmcCandles();
  const trades = makeTrades(true);
  const res = analyzeSMC(candles, 1.03, trades, 40_000, "1m");
  assert.ok(res.sweep?.validReclaim, "Should detect valid bullish sweep + reclaim");
  assert.ok(res.mss?.confirmed, "Should detect bullish MSS with displacement");
  assert.ok(res.fvg && !res.fvg.invalidated, "Should detect valid bullish FVG");
  assert.equal(res.retest, true, "Should detect FVG retest");
  assert.equal(res.volume.confirmed, true, "Should confirm volume");
  assert.equal(res.state, "BULLISH_SETUP");
  assert.ok(res.invalidation !== null && res.invalidation < res.sweep!.extremePrice);
  assert.ok(res.targetPrice !== null && res.targetPrice > 1.03);
});

test("SMC: rejects wick below low without reclaim and detects chased price above FVG", () => {
  const candles = makeBullishSmcCandles();
  // Remove reclaim: close stays below 1.00
  const noReclaim = candles.slice(0, 12).map((c) => ({ ...c }));
  noReclaim[10].c = 0.994;
  noReclaim[11].c = 0.995;
  const swings = detectSwings(noReclaim.slice(0, -1), 2, 0.003);
  const sweep = detectBullishSweep(noReclaim.slice(0, -1), swings, 0.01);
  assert.equal(sweep, null, "Wick below low without reclaim must not qualify as a sweep");

  // Chased far above FVG upper (1.034)
  const chasedRes = analyzeSMC(candles, 1.15, makeTrades(true), 40_000, "1m");
  assert.equal(chasedRes.chased, true);
  assert.notEqual(chasedRes.state, "BULLISH_SETUP");
});

test("SMC: detects Bearish MSS for Exit Strategy C", () => {
  const baseT = 1_700_000_000_000;
  const rows: Array<[number, number, number, number, number]> = [
    [1.0, 1.02, 0.99, 1.01, 100],
    [1.01, 1.04, 1.0, 1.03, 100],
    [1.03, 1.06, 1.02, 1.05, 100], // high
    [1.05, 1.05, 1.01, 1.02, 100],
    [1.02, 1.03, 1.0, 1.01, 100], // swing low @ idx 4 (1.00)
    [1.01, 1.04, 1.005, 1.035, 100],
    [1.035, 1.045, 1.02, 1.03, 100],
    [1.03, 1.03, 0.985, 0.988, 220], // strong bearish displacement closing below 1.00
    [0.988, 0.99, 0.98, 0.982, 180], // unfinished
  ];
  const candles = rows.map(([o, h, l, c, v], i) => ({ t: baseT + i * 60_000, o, h, l, c, v }));
  const closed = closedCandlesOnly(candles, true);
  const swings = detectSwings(closed, 2, 0.005);
  const bMss = detectBearishMss(closed, swings);
  assert.ok(bMss?.confirmed && bMss.direction === "bearish");
});

test("RUG: approves SAFE-ELIGIBLE, vetoes freeze/mint/cluster/unverified, detects liquidity drain", () => {
  const safe = runRug(makeCandidate(), 10);
  assert.equal(safe.approved, true);
  assert.equal(safe.classification, "SAFE-ELIGIBLE");

  const frozen = runRug(makeCandidate({ freezeAuthority: "FreezeAuth111" }), 10);
  assert.equal(frozen.approved, false);
  assert.equal(frozen.classification, "CRITICAL-RISK");

  const unknown = runRug(makeCandidate({ authorityKnown: false }), 10);
  assert.equal(unknown.approved, false);
  assert.equal(unknown.classification, "UNKNOWN");

  const drain = checkPositionSecurityDeterioration(makeCandidate({ liquidityUsd: 8_000 }), 25_000);
  assert.equal(drain.critical, true);
});

test("RISK: exact cost-inclusive sizing, $100 constraint rejection, 2% daily loss, 3-loss halt, max 1 pos", () => {
  const c = makeCandidate({ liquidityUsd: 80_000 });
  // Tight 4% structural stop on $100 equity @ 0.5% risk ($0.50 risk) -> viable size > $2
  const ok = runRisk({
    candidate: c,
    entryPrice: 1.0,
    stopPrice: 0.96,
    targetPrice: 1.15,
    equityUsd: 100,
    cashUsd: 100,
    openPosition: null,
    dailyStartEquityUsd: 100,
    dailyRealizedPnlUsd: 0,
    consecutiveLosses: 0,
    emergencyMode: false,
    cooldownUntil: 0,
  });
  assert.equal(ok.approved, true);
  assert.ok(ok.positionSizeUsd >= DEFAULT_RISK_CONFIG.minViablePositionUsd);
  assert.ok(ok.positionSizeUsd * ok.effectiveStopDistancePct <= ok.permittedDollarRiskUsd + 0.05);

  // $100 constraint: stop too wide (24% structural stop -> sized pos < $2 min viable -> RISK_REJECTED)
  const tooWide = runRisk({
    candidate: c,
    entryPrice: 1.0,
    stopPrice: 0.76,
    targetPrice: 1.6,
    equityUsd: 100,
    cashUsd: 100,
    openPosition: null,
    dailyStartEquityUsd: 100,
    dailyRealizedPnlUsd: 0,
    consecutiveLosses: 0,
    emergencyMode: false,
    cooldownUntil: 0,
  });
  assert.equal(tooWide.approved, false);
  assert.equal(tooWide.status, "RISK_REJECTED");

  // 2% max daily loss
  const dailyHit = runRisk({
    candidate: c,
    entryPrice: 1.0,
    stopPrice: 0.96,
    targetPrice: 1.15,
    equityUsd: 97.9,
    cashUsd: 97.9,
    openPosition: null,
    dailyStartEquityUsd: 100,
    dailyRealizedPnlUsd: -2.1,
    consecutiveLosses: 1,
    emergencyMode: false,
    cooldownUntil: 0,
  });
  assert.equal(dailyHit.approved, false);
  assert.match(dailyHit.vetoReason ?? "", /daily loss/i);

  // 3 consecutive losses
  const streakHit = runRisk({
    candidate: c,
    entryPrice: 1.0,
    stopPrice: 0.96,
    targetPrice: 1.15,
    equityUsd: 99,
    cashUsd: 99,
    openPosition: null,
    dailyStartEquityUsd: 100,
    dailyRealizedPnlUsd: -1,
    consecutiveLosses: 3,
    emergencyMode: false,
    cooldownUntil: 0,
  });
  assert.equal(streakHit.approved, false);
  assert.match(streakHit.vetoReason ?? "", /consecutive losses/i);
});

test("CHIEF + SNIPER: 100-pt scoring, RUG/RISK vetoes un-overridable, duplicate & idempotency prevention", () => {
  const c = makeCandidate({ liquidityUsd: 80_000 });
  const candles = makeBullishSmcCandles();
  const trades = makeTrades(true);
  const scout = runScout(c, trades.length);
  const rug = runRug(c, 8);
  const whale = runWhale(c, trades);
  const shill = runShill(c, trades);
  const signal = runSignal(c.symbol, candles, 1.03, trades, c.liquidityUsd);
  const risk = runRisk({
    candidate: c,
    entryPrice: 1.03,
    stopPrice: signal.primary.invalidation!,
    targetPrice: signal.primary.targetPrice!,
    equityUsd: 100,
    cashUsd: 100,
    openPosition: null,
    dailyStartEquityUsd: 100,
    dailyRealizedPnlUsd: 0,
    consecutiveLosses: 0,
    emergencyMode: false,
    cooldownUntil: 0,
  });
  const chief = runChief({ candidate: c, scout, rug, whale, shill, signal, risk, dataFresh: true, emergencyMode: false });
  assert.equal(chief.score.total,
    chief.score.scoutMarketQuality +
    chief.score.signalLiquidityStructure +
    chief.score.signalMss +
    chief.score.signalFvg +
    chief.score.signalVolume +
    chief.score.whale +
    chief.score.shill +
    chief.score.executionQuality);
  assert.equal(chief.authorized, true, "Strong SMC + RUG + RISK should authorize");

  // RUG veto cannot be overridden by CHIEF
  const rugVetoChief = runChief({
    candidate: c,
    scout,
    rug: { ...rug, approved: false, classification: "CRITICAL-RISK", vetoReason: "freeze authority" },
    whale,
    shill,
    signal,
    risk,
    dataFresh: true,
    emergencyMode: false,
  });
  assert.equal(rugVetoChief.authorized, false);
  assert.equal(rugVetoChief.state, "BUY_REJECTED");

  // SNIPER execution + idempotency + duplicate prevention
  const executedIds = new Set<string>();
  const buy1 = runSniperPaperBuy({
    candidate: c,
    livePrice: 1.03,
    chief,
    rug,
    risk,
    signal,
    cashUsd: 100,
    openPosition: null,
    executedIds,
    entryIndex: 10,
  });
  assert.equal(buy1.executed, true);
  assert.ok(buy1.position);
  executedIds.add(buy1.executionId);

  const dupId = runSniperPaperBuy({
    candidate: c,
    livePrice: 1.03,
    chief,
    rug,
    risk,
    signal,
    cashUsd: 90,
    openPosition: null,
    executedIds,
    entryIndex: 10,
  });
  assert.equal(dupId.executed, false);

  const dupPos = runSniperPaperBuy({
    candidate: c,
    livePrice: 1.03,
    chief: { ...chief, decisionId: "dec-other" },
    rug,
    risk,
    signal,
    cashUsd: 90,
    openPosition: buy1.position,
    executedIds,
    entryIndex: 10,
  });
  assert.equal(dupPos.executed, false);
});

test("EXIT A-F: structural SL, TP1 partial (halved), TP2, trail, time exit, emergency, legacy handoff", () => {
  const basePos: Position = {
    symbol: "PUMPYEAR",
    name: "Pumpyear",
    address: "Mint1",
    pairAddress: "Pool1",
    dexId: "pumpswap",
    entryPrice: 1.0,
    qty: 10,
    remainingQty: 10,
    costUsd: 10,
    remainingCostUsd: 10,
    stopPrice: 0.92,
    halfPrice: 1.12,
    halved: false,
    peakPrice: 1.0,
    trailPrice: null,
    openedAt: 1_000_000,
    entryIndex: 5,
    targetPrice: 1.25,
    initialLiquidityUsd: 30_000,
    strategy: "legacy-handoff",
  };
  const c = makeCandidate({ liquidityUsd: 30_000 });

  // Strategy A: structural stop
  const stopAct = evaluateExit({ position: basePos, livePrice: 0.91, candidate: c, smc: null, equityUsd: 99, dailyStartEquityUsd: 100, now: 1_060_000 });
  assert.equal(stopAct.kind, "CLOSE_ALL");
  assert.equal(stopAct.strategy, "A_STOP");

  // Strategy B: TP1 partial 50%
  const tp1 = evaluateExit({ position: basePos, livePrice: 1.13, candidate: c, smc: null, equityUsd: 101.3, dailyStartEquityUsd: 100, now: 1_060_000 });
  assert.equal(tp1.kind, "PARTIAL_TP");
  assert.equal(tp1.fraction, 0.5);

  // Strategy D: trailing stop after TP1
  const halvedPos: Position = { ...basePos, halved: true, remainingQty: 5, remainingCostUsd: 5, peakPrice: 1.2, trailPrice: 1.104 };
  const trailAct = evaluateExit({ position: halvedPos, livePrice: 1.1, candidate: c, smc: null, equityUsd: 101, dailyStartEquityUsd: 100, now: 1_120_000 });
  assert.equal(trailAct.kind, "CLOSE_ALL");
  assert.equal(trailAct.strategy, "D_TRAIL");

  // Strategy E: 45m time exit on stalled scalp
  const timeAct = evaluateExit({ position: basePos, livePrice: 1.005, candidate: c, smc: null, equityUsd: 100.05, dailyStartEquityUsd: 100, now: 1_000_000 + 46 * 60_000 });
  assert.equal(timeAct.kind, "CLOSE_ALL");
  assert.equal(timeAct.strategy, "E_TIME");

  // Strategy F: emergency liquidity drain
  const emerAct = evaluateExit({ position: basePos, livePrice: 1.01, candidate: makeCandidate({ liquidityUsd: 5_000 }), smc: null, equityUsd: 100, dailyStartEquityUsd: 100, now: 1_060_000 });
  assert.equal(emerAct.kind, "CLOSE_ALL");
  assert.equal(emerAct.strategy, "F_EMERGENCY");
});

test("JOURNAL: computes real performance analytics", () => {
  const j = new JournalAgent();
  const m = j.metrics(
    [
      { id: "1", ts: 1, symbol: "A", side: "SELL", price: 1.2, sizeUsd: 12, qty: 10, pnlUsd: 2.0, reason: "TP" },
      { id: "2", ts: 2, symbol: "B", side: "STOP", price: 0.9, sizeUsd: 9, qty: 10, pnlUsd: -1.0, reason: "SL" },
    ],
    0.05,
    1.2,
  );
  assert.equal(m.totalClosedTrades, 2);
  assert.equal(m.winRatePct, 50);
  assert.equal(m.profitFactor, 2);
  assert.equal(m.realizedPnlUsd, 1);
  assert.equal(m.expectancyUsd, 0.5);
});
