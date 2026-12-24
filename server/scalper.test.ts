import { test } from "node:test";
import assert from "node:assert/strict";
import {
  INSTRUMENT_MAP,
  computePnlUsd,
  isMarketSessionOpen,
  isTickFreshForTrading,
  kuwaitDateStr,
  normalizeBidAsk,
  validateTick,
} from "./scalperGuard.ts";
import { evaluateInstrument } from "./scalperStrategy.ts";
import { migrateToScalperState } from "./scalperPersist.ts";
import type { LiveTick, ScalpCandle } from "./scalperTypes.ts";

const XAU = INSTRUMENT_MAP.get("XAUUSD")!;
const EUR = INSTRUMENT_MAP.get("EURUSD")!;
const JPY = INSTRUMENT_MAP.get("USDJPY")!;

test("XAUUSD 0.01 lot P&L: $1 move = $1.00, spread charged on bid/ask", () => {
  // Buy at ask 3650.30, sell at bid 3652.05 => +$1.75
  assert.equal(computePnlUsd(XAU, "BUY", 3650.30, 3652.05, {}), 1.75);
  // Sell at bid 3650.00, cover at ask 3648.25 => +$1.75
  assert.equal(computePnlUsd(XAU, "SELL", 3650.00, 3648.25, {}), 1.75);
  // Immediate round-trip costs the spread
  assert.equal(computePnlUsd(XAU, "BUY", 3650.30, 3650.00, {}), -0.30);
});

test("EURUSD & USDJPY 0.10 lot P&L math", () => {
  assert.equal(computePnlUsd(EUR, "BUY", 1.07000, 1.07020, { eurusd: 1.07 }), 2.00);
  const jpyPnl = computePnlUsd(JPY, "BUY", 160.00, 160.02, { usdjpy: 160 });
  assert.equal(jpyPnl, 1.25); // 2 pips * (10000/160 * 0.01) = $1.25
});

test("normalizeBidAsk enforces realistic minimum spread floor", () => {
  const n = normalizeBidAsk(XAU, 3650, 3650)!;
  assert.ok(n.spread >= XAU.minSpread - 1e-9);
});

test("sanity guard rejects bad ticks (>1.5% spike in <10s or >0.5% off secondary feed)", () => {
  const now = Date.UTC(2026, 11, 24, 9, 0, 0);
  const prev: LiveTick = {
    symbol: "XAUUSD",
    bid: 3650.0,
    ask: 3650.3,
    mid: 3650.15,
    spread: 0.3,
    ts: now - 1000,
    receivedAt: now - 1000,
    lastMoveAt: now - 1000,
    source: "OANDA:XAUUSD",
    session: "market",
    secondaryMid: 3650.2,
    secondaryAt: now - 2000,
  };
  // +3% spike in 1 second -> rejected
  assert.equal(validateTick(XAU, { bid: 3760, ask: 3760.3, mid: 3760.15, ts: now }, prev, now).ok, false);
  // +0.8% disagreement vs Swissquote secondary feed -> rejected
  assert.equal(validateTick(XAU, { bid: 3680, ask: 3680.3, mid: 3680.15, ts: now }, prev, now).ok, false);
  // Normal +$0.50 move -> accepted
  assert.equal(validateTick(XAU, { bid: 3650.5, ask: 3650.8, mid: 3650.65, ts: now }, prev, now).ok, true);
});

test("market hours & staleness block weekend and frozen holiday quotes", () => {
  const sat = Date.UTC(2026, 11, 26, 12, 0, 0); // Saturday
  assert.equal(isMarketSessionOpen(XAU, sat), false);
  const thu = Date.UTC(2026, 11, 24, 9, 0, 0); // Thursday 09:00 UTC
  assert.equal(isMarketSessionOpen(XAU, thu), true);
  const staleTick: LiveTick = {
    symbol: "XAUUSD",
    bid: 3650,
    ask: 3650.3,
    mid: 3650.15,
    spread: 0.3,
    ts: thu - 60_000,
    receivedAt: thu,
    lastMoveAt: thu - 60_000,
    source: "OANDA:XAUUSD",
    session: "market",
  };
  assert.equal(isTickFreshForTrading(XAU, staleTick, thu).open, false);
});

test("Kuwait date rolls over at 21:00 UTC (00:00 UTC+3)", () => {
  assert.equal(kuwaitDateStr(Date.UTC(2026, 11, 24, 20, 59, 0)), "2026-12-24");
  assert.equal(kuwaitDateStr(Date.UTC(2026, 11, 24, 21, 0, 0)), "2026-12-25");
});

test("one-shot migration archives memecoin history and resets cash to $100", () => {
  const oldState = {
    cash: 89.65,
    startedAt: 1798000000000,
    trades: [{ id: "old-1", symbol: "KEKIUS", pnlUsd: -4.53 }],
    grokJournal: [{ id: "grok-1", symbol: "QBTC", pnlUsd: -1.47 }],
    migrations: { freshWallet100_grokManual_20261223: true },
  };
  const first = migrateToScalperState(oldState);
  assert.equal(first.migrated, true);
  assert.equal(first.state.cash, 100);
  assert.equal(first.state.migrations.scalperReset100_20261224, true);
  assert.ok(first.state.archivedMemecoin);
  // Second load does NOT reset again
  first.state.cash = 107.5;
  const second = migrateToScalperState(first.state as unknown as Record<string, unknown>);
  assert.equal(second.migrated, false);
  assert.equal(second.state.cash, 107.5);
});

test("ANALYST produces a BUY proposal on a clean uptrend breakout with low spread", () => {
  const now = Date.UTC(2026, 11, 24, 9, 0, 0);
  const candles: ScalpCandle[] = [];
  let p = 3640;
  for (let i = 0; i < 30; i += 1) {
    const o = p;
    const c = p + (i % 4 === 0 ? -0.2 : 0.45);
    candles.push({ t: now - (30 - i) * 60_000, o, h: Math.max(o, c) + 0.6, l: Math.min(o, c) - 0.5, c, v: 20 });
    p = c;
  }
  const tick: LiveTick = {
    symbol: "XAUUSD",
    bid: p + 0.4,
    ask: p + 0.65,
    mid: p + 0.525,
    spread: 0.25,
    ts: now - 500,
    receivedAt: now,
    lastMoveAt: now - 500,
    source: "OANDA:XAUUSD",
    session: "market",
  };
  const ev = evaluateInstrument(XAU, tick, candles, {}, null, new Map(), now);
  assert.equal(ev.row.marketOpen, true);
  assert.ok(ev.proposal, "expected a ready proposal");
  assert.equal(ev.proposal!.direction, "BUY");
  assert.ok(ev.proposal!.score >= 62);
});
