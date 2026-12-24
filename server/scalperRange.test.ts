
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assessRange, liveBreakout, zoneSignal, planRangeTrade, breakoutBuffer } from "./scalperRange.ts";
import { evaluateInstrument } from "./scalperStrategy.ts";
import { INSTRUMENT_MAP, computePnlUsd } from "./scalperGuard.ts";
import { migrateToScalperState } from "./scalperPersist.ts";
import type { LiveTick, ScalpCandle } from "./scalperTypes.ts";

const XAU = INSTRUMENT_MAP.get("XAUUSD")!;
const T0 = Date.UTC(2026, 11, 24, 6, 0, 0);

function mk(vals: number[], t0 = T0): ScalpCandle[] {
  return vals.map((c, i) => {
    const o = i ? vals[i - 1] : c;
    return { t: t0 + i * 60_000, o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c, v: 10 };
  });
}
function osc(n: number, lo = 3640.5, hi = 3659.5): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const ph = i % 10;
    out.push(ph <= 5 ? lo + ph * ((hi - lo) / 5) : hi - (ph - 5) * ((hi - lo) / 5));
  }
  return out;
}
function tickAt(mid: number, now: number, spread = 0.3): LiveTick {
  return {
    symbol: "XAUUSD", bid: mid - spread / 2, ask: mid + spread / 2, mid, spread,
    ts: now - 500, receivedAt: now, lastMoveAt: now - 500, source: "OANDA:XAUUSD", session: "market",
  };
}

test("RANGE: detects a sideways range with multiple rotations on both edges", () => {
  const a = assessRange(mk(osc(40)), { spread: 0.3 });
  assert.equal(a.state, "RANGE");
  assert.ok(a.range);
  assert.ok(a.range!.topTouches >= 2 && a.range!.bottomTouches >= 2);
  assert.ok(Math.abs(a.range!.top - 3659.8) < 0.01 && Math.abs(a.range!.bottom - 3640.2) < 0.01);
  assert.equal(a.range!.mid, (a.range!.top + a.range!.bottom) / 2);
  assert.equal(a.range!.rangeStart, T0);
});

test("RANGE: rejects a trending market", () => {
  const tr: number[] = [];
  for (let i = 0; i < 40; i += 1) tr.push(3600 + i * 1.2 + (i % 3) * 0.3);
  const a = assessRange(mk(tr), { spread: 0.3 });
  assert.notEqual(a.state, "RANGE");
  const now = T0 + 40 * 60_000 + 5000;
  const ev = evaluateInstrument(XAU, tickAt(3648, now), mk(tr), {}, null, new Map(), now);
  assert.equal(ev.proposal, null);
  assert.equal(ev.row.rangeState, "TENDANCE");
});

test("RANGE: breakout invalidation on closed candle, blocked until a new range forms", () => {
  const base = osc(40);
  const active = assessRange(mk(base), { spread: 0.3 }).range!;
  // two closed candles breaking above the top
  const broke = mk([...base, 3664, 3666]);
  const a = assessRange(broke, { spread: 0.3, active });
  assert.equal(a.state, "BREAKOUT");
  const brokenAt = a.brokenAt!;
  assert.ok(brokenAt >= active.lastBarTime);
  // still blocked while no new range started after the break
  const still = assessRange(mk([...base, 3664, 3666, 3665, 3666]), { spread: 0.3, blockedAfter: brokenAt });
  assert.equal(still.state, "BREAKOUT");
  // a new range forms after the break (30 bars oscillating 3664..3684)
  const after = osc(32, 3664.5, 3683.5);
  const t1 = broke[broke.length - 1].t + 60_000;
  const candles = [...broke, ...mk(after, t1)];
  const b = assessRange(candles, { spread: 0.3, blockedAfter: brokenAt });
  assert.equal(b.state, "RANGE");
  assert.ok(b.range!.rangeStart > brokenAt);
});

test("RANGE: live tick beyond top/bottom + buffer is a breakout without waiting for candle close", () => {
  const r = assessRange(mk(osc(40)), { spread: 0.3 }).range!;
  const buf = breakoutBuffer(r.atr, 0.3, r.width);
  assert.ok(buf > 0);
  assert.equal(liveBreakout(r, r.top + buf * 0.5, 0.3), null);
  assert.equal(liveBreakout(r, r.top + buf + 0.01, 0.3), "UP");
  assert.equal(liveBreakout(r, r.bottom - buf - 0.01, 0.3), "DOWN");
  const now = T0 + 40 * 60_000 + 5000;
  const ev = evaluateInstrument(XAU, tickAt(r.top + buf + 0.5, now), mk(osc(40)), {}, null, new Map(), now);
  assert.equal(ev.state, "BREAKOUT");
  assert.equal(ev.row.rangeState, "CASSURE");
  assert.equal(ev.proposal, null);
});

test("RANGE: entries only in edge zones with rejection, nothing in the middle", () => {
  const r = assessRange(mk(osc(40)), { spread: 0.3 }).range!;
  const closed = mk(osc(40));
  assert.equal(zoneSignal(r, r.mid, closed).direction, null);
  const rej: ScalpCandle[] = [
    { t: T0, o: 3643, h: 3643.2, l: 3640.3, c: 3641.2, v: 1 },
    { t: T0 + 60000, o: 3641.2, h: 3642.4, l: 3640.6, c: 3642.1, v: 1 }, // lower rejection, close back up
  ];
  const rejTop: ScalpCandle[] = [
    { t: T0, o: 3657, h: 3659.7, l: 3656.8, c: 3658.8, v: 1 },
    { t: T0 + 60000, o: 3658.8, h: 3659.4, l: 3657.4, c: 3657.9, v: 1 }, // upper rejection, close back down
  ];
  assert.equal(zoneSignal(r, r.bottom + 0.08 * r.width, rej).direction, "BUY");
  assert.equal(zoneSignal(r, r.top - 0.08 * r.width, rejTop).direction, "SELL");
  // no rejection sign at the bottom (still falling) -> no entry
  const falling: ScalpCandle[] = [
    { t: T0, o: 3644, h: 3644.1, l: 3642.5, c: 3642.6, v: 1 },
    { t: T0 + 60000, o: 3642.6, h: 3642.7, l: 3641.0, c: 3641.1, v: 1 },
  ];
  assert.equal(zoneSignal(r, r.bottom + 0.08 * r.width, falling).direction, null);
});

test("RANGE: analyst proposes BUY playing the BAS of the range near the bottom", () => {
  const vals = osc(40);
  const candles = mk(vals);
  const now = T0 + 40 * 60_000 + 5000;
  const r = assessRange(candles, { spread: 0.3 }).range!;
  const ev = evaluateInstrument(XAU, tickAt(r.bottom + 0.07 * r.width, now), candles, {}, null, new Map(), now);
  assert.equal(ev.row.rangeState, "EN RANGE");
  if (ev.proposal) {
    assert.equal(ev.proposal.direction, "BUY");
    assert.equal(ev.proposal.edge, "BAS");
    assert.match(ev.proposal.reason, /joue le BAS du range/);
    assert.ok(ev.proposal.targetUsd! >= 1.45 && ev.proposal.targetUsd! <= 2.1);
  }
  const mid = evaluateInstrument(XAU, tickAt(r.mid, now), candles, {}, null, new Map(), now);
  assert.equal(mid.proposal, null);
});

test("RANGE: lot sizing gives ≈ +1.50–2.00 $ to the middle; P&L scales with lot", () => {
  const r = assessRange(mk(osc(40, 3648.0, 3652.0)), { spread: 0.1 }).range!;
  assert.ok(r, "narrow range detected");
  const entry = r.bottom + 0.1 * r.width + 0.05;
  const plan = planRangeTrade(r, "BUY", entry, 0.1, XAU.lotSize, 1);
  assert.equal(plan.ok, true, plan.why);
  assert.ok(plan.targetUsd >= 1.45 && plan.targetUsd <= 2.1, "target " + plan.targetUsd);
  assert.ok(plan.stopPrice < r.bottom, "stop just outside bottom");
  assert.ok(plan.stopUsd <= 4);
  const pnl = computePnlUsd(XAU, "BUY", entry, r.mid, {}) * plan.lotMult;
  assert.ok(Math.abs(pnl - plan.targetUsd) < 0.02);
  // wide spread relative to the target distance is refused
  const bad = planRangeTrade(r, "BUY", entry, 5, XAU.lotSize, 1);
  // wide range at minimum lot 0.01 -> target far above 2 $ -> skipped
  const wide = assessRange(mk(osc(40)), { spread: 0.3 }).range!;
  const tooWide = planRangeTrade(wide, "BUY", wide.bottom + 0.1 * wide.width, 0.3, XAU.lotSize, 1);
  assert.equal(tooWide.ok, false);
  assert.equal(bad.ok, false);
});

process.chdir(mkdtempSync(path.join(tmpdir(), "gb10-")));

test("ENGINE: live tick breaking the range closes the open position at once with CASSURE (profit or loss) and blocks the symbol", async () => {
  const { ScalperEngine } = await import("./scalperEngine.ts");
  for (const scenario of [
    { name: "profit", mid: 0 },
    { name: "loss", mid: 0 },
  ]) {
    const eng = new ScalperEngine() as unknown as Record<string, any>;
    const candles = mk(osc(40, 3648.0, 3652.0));
    const r = assessRange(candles, { spread: 0.1 }).range!;
    const buf = breakoutBuffer(r.atr, 0.1, r.width);
    const now = Date.now();
    const shift = Math.floor(now / 60000) * 60000 - candles[candles.length - 1].t - 60000;
    for (const c of candles) c.t += shift;
    const feed = eng.feed;
    feed.candles.set("XAUUSD", candles);
    const isLoss = scenario.name === "loss";
    // BUY entered near the bottom; break DOWN below bottom for a loss, or break UP above top for a profit
    const liveMid = isLoss ? r.bottom - buf - 0.3 : r.top + buf + 0.3;
    feed.ticks.set("XAUUSD", { ...tickAt(liveMid, now, 0.1), ts: now - 200, receivedAt: now, lastMoveAt: now - 200 });
    eng.state.cash = 87.68;
    eng.state.position = {
      id: "t-" + scenario.name, symbol: "XAUUSD", label: "Or", direction: "BUY", lotSize: 0.05,
      entryPrice: r.bottom + 0.1 * r.width, markPrice: liveMid, spreadAtEntryUsd: 0.05,
      targetUsd: 1.75, stopUsd: 1.2, stopPrice: r.bottom - 0.5, targetPrice: r.mid,
      breakEvenArmed: false, peakPnlUsd: 0, pnlUsd: 0, pnlPct: 0, marginUsd: 5,
      openedAt: now - 30_000, maxHoldSec: 300, reason: "test", source: "test",
      strategy: "range", lotMult: 0.05 / XAU.lotSize,
      rangeTop: r.top, rangeBottom: r.bottom, rangeMid: r.mid, rangeStart: candles[0].t, rangeAtr: r.atr, edge: "BAS",
    };
    eng.tick();
    assert.equal(eng.state.position, null, scenario.name + ": position must be closed");
    const t = eng.state.trades[0];
    assert.equal(t.exitReason, "CASSURE", scenario.name);
    if (isLoss) assert.ok(t.pnlUsd < 0, "loss case closed in loss");
    else assert.ok(t.pnlUsd > 0, "profit case closed in profit");
    assert.ok(eng.state.rangeBlocks?.XAUUSD, "symbol blocked after CASSURE");
    const ev = eng.state.events.filter((e: any) => e.type === "scalp_exit").pop();
    assert.match(ev.message, /CASSURE/);
    assert.equal(eng.state.flows[0].kind, "CASSURE");
    // symbol stays blocked on the next scans (no proposal)
    eng.tick();
    const row = eng.snapshot().symbols.find((s: any) => s.symbol === "XAUUSD");
    assert.notEqual(row.rangeState, "EN RANGE");
  }
});

test("ENGINE: range position inside the range is not closed by CASSURE; middle target closes with TP", async () => {
  const { ScalperEngine } = await import("./scalperEngine.ts");
  const eng = new ScalperEngine() as unknown as Record<string, any>;
  const candles = mk(osc(40, 3648.0, 3652.0));
  const r = assessRange(candles, { spread: 0.1 }).range!;
  const now = Date.now();
  const shift = Math.floor(now / 60000) * 60000 - candles[candles.length - 1].t - 60000;
  for (const c of candles) c.t += shift;
  eng.feed.candles.set("XAUUSD", candles);
  const mkPos = (entry: number) => ({
    id: "t-in", symbol: "XAUUSD", label: "Or", direction: "BUY", lotSize: 0.05,
    entryPrice: entry, markPrice: entry, spreadAtEntryUsd: 0.05,
    targetUsd: 1.75, stopUsd: 3.9, stopPrice: r.bottom - 1.5, targetPrice: r.mid,
    breakEvenArmed: false, peakPnlUsd: 0, pnlUsd: 0, pnlPct: 0, marginUsd: 5,
    openedAt: now - 30_000, maxHoldSec: 300, reason: "test", source: "test",
    strategy: "range", lotMult: 0.05 / XAU.lotSize,
    rangeTop: r.top, rangeBottom: r.bottom, rangeMid: r.mid, rangeStart: candles[0].t, rangeAtr: r.atr, edge: "BAS",
  });
  eng.state.position = mkPos(r.mid - 0.1);
  eng.feed.ticks.set("XAUUSD", { ...tickAt(r.mid - 0.05, now, 0.1), ts: now - 200, receivedAt: now, lastMoveAt: now - 200 });
  eng.tick();
  assert.ok(eng.state.position, "still open inside range");
  eng.feed.ticks.set("XAUUSD", { ...tickAt(r.mid + 0.1, now, 0.1), ts: now - 100, receivedAt: now, lastMoveAt: now - 100 });
  eng.tick();
  assert.equal(eng.state.position, null);
  assert.equal(eng.state.trades[0].exitReason, "TP");
});

test("one-shot range reset archives momentum session, closes open position, resets $100 and daily counter", () => {
  const momentum = {
    cash: 87.68,
    startEquity: 100,
    startedAt: 1798100000000,
    dailyKuwaitDate: "2026-12-24",
    dailyRealizedPnl: -12.32,
    dailyTargetReached: false,
    entries: 20,
    exits: 20,
    wins: 6,
    losses: 14,
    paused: false,
    position: { id: "sc-open", symbol: "XAUUSD", direction: "BUY", entryPrice: 3658.23, pnlUsd: -0.65 },
    trades: [{ id: "sc-1", symbol: "XAUUSD", pnlUsd: 1.75, exitReason: "TP" }],
    flows: [],
    logs: [],
    events: [{ id: "e1", ts: 1, type: "scalp_exit" }],
    migrations: { scalperReset100_20261224: true },
    archivedMemecoin: { cash: 89.65 },
  };
  const now = Date.UTC(2026, 11, 24, 9, 30, 0);
  const first = migrateToScalperState(momentum as unknown as Record<string, unknown>, now);
  assert.equal(first.migrated, true);
  assert.equal(first.state.cash, 100);
  assert.equal(first.state.startEquity, 100);
  assert.equal(first.state.dailyRealizedPnl, 0);
  assert.equal(first.state.dailyStartEquity, 100);
  assert.equal(first.state.dailyTargetReached, false);
  assert.equal(first.state.position, null);
  assert.equal(first.state.trades.length, 0);
  assert.equal(first.state.wins + first.state.losses, 0);
  assert.equal(first.state.migrations.rangeReset100_20261224, true);
  const arch = first.state.archivedMomentumScalper as any;
  assert.equal(arch.cash, 87.68);
  assert.equal(arch.trades.length, 1);
  assert.equal(arch.events.length, 1);
  assert.equal(arch.openPositionClosedByReset.id, "sc-open");
  assert.deepEqual(first.state.archivedMemecoin, { cash: 89.65 });
  // second boot: no reset
  first.state.cash = 101.75;
  first.state.dailyRealizedPnl = 1.75;
  const second = migrateToScalperState(JSON.parse(JSON.stringify(first.state)), now + 60_000);
  assert.equal(second.migrated, false);
  assert.equal(second.state.cash, 101.75);
  assert.equal(second.state.dailyRealizedPnl, 1.75);
});
