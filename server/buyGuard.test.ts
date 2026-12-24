import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBuyPrice } from "./buyGuard.ts";
import { runRisk } from "./agents/risk.ts";

const PAIR = "HuiVESn55KSDiRtiUqBhwDK8wR3R41uch7MdAEiyT84p";
const now = 1798069336920;

test("KEKIUS 02:42:16 stale entry 0.00010358 vs real ~0.0000981 is rejected against last confirmed price", () => {
  const v = checkBuyPrice({
    pair: PAIR,
    fresh: { pair: PAIR, price: 0.000103583, at: now - 40_000, source: "dexscreener" },
    confirmed: { pair: PAIR, price: 0.0000981, at: now - 3000 },
    now,
  });
  assert.equal(v.ok, false);
  assert.equal(v.status, 503);
});

test("fresh but >3% off the caller's expected price is rejected", () => {
  const v = checkBuyPrice({
    pair: PAIR,
    fresh: { pair: PAIR, price: 0.000103583, at: now - 500, source: "dexscreener" },
    expectedPrice: 0.0000981,
    now,
  });
  assert.equal(v.ok, false);
  assert.equal(v.status, 409);
});

test("fresh but >3% off last confirmed price of same pair is rejected", () => {
  const v = checkBuyPrice({
    pair: PAIR,
    fresh: { pair: PAIR, price: 0.000103583, at: now - 500, source: "dexscreener" },
    confirmed: { pair: PAIR, price: 0.0000981, at: now - 3000 },
    now,
  });
  assert.equal(v.ok, false);
});

test("no fresh price, or price of another pair, is rejected", () => {
  assert.equal(checkBuyPrice({ pair: PAIR, fresh: null, now }).ok, false);
  assert.equal(checkBuyPrice({ pair: PAIR, fresh: { pair: "OTHER", price: 0.0001, at: now, source: "dexscreener" }, now }).ok, false);
});

test("fresh price within 3% is accepted", () => {
  const v = checkBuyPrice({
    pair: PAIR,
    fresh: { pair: PAIR, price: 0.0000985, at: now - 800, source: "dexscreener" },
    expectedPrice: 0.0000981,
    confirmed: { pair: PAIR, price: 0.000101, at: now - 90_000 },
    now,
  });
  assert.equal(v.ok, true);
});

const baseRisk = {
  candidate: { symbol: "X", liquidityUsd: 50000 } as never,
  entryPrice: 1,
  stopPrice: 0.94,
  targetPrice: 1.15,
  equityUsd: 89.65,
  cashUsd: 89.65,
  openPosition: null,
  dailyStartEquityUsd: 97.78,
  dailyRealizedPnlUsd: -8,
  consecutiveLosses: 0,
  emergencyMode: false,
  cooldownUntil: 0,
};

test("daily loss > 2% rejects in auto mode but never in manual mode", () => {
  const auto = runRisk(baseRisk as never);
  assert.equal(auto.approved, false);
  assert.match(auto.vetoReason ?? "", /max daily loss/);
  const manual = runRisk({ ...baseRisk, ignoreDailyLossLimit: true } as never);
  assert.doesNotMatch(manual.vetoReason ?? "", /max daily loss/);
});
