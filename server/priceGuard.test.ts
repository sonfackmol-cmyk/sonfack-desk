import { test } from "node:test";
import assert from "node:assert/strict";
import { candlesDisagreeWithDex, checkTick, samePair } from "./priceGuard.ts";

const ROBO = "7rQSkdDivtLtWyEdhA1qwT784LLArtAzYUL6ewnivsb4";
const PENGU = "B4Vwozy1FGtp8SELXSXydWSzavPUGnJ77DURV2k4MhUV";

test("ROBO bad tick 2026-12-23: PENGU trade price is rejected against ROBO DexScreener price", () => {
  const now = 1798021988568;
  const ref = { pair: ROBO, price: 0.0002128, at: now - 2000 };
  const v = checkTick(ROBO, 0.00317, ref, now);
  assert.equal(v.ok, false);
});

test("normal ROBO trade tick within 25% is accepted", () => {
  const now = Date.now();
  const ref = { pair: ROBO, price: 0.0002128, at: now - 1000 };
  assert.equal(checkTick(ROBO, 0.0002165, ref, now).ok, true);
  assert.equal(checkTick(ROBO, 0.0002128 * 1.24, ref, now).ok, true);
  assert.equal(checkTick(ROBO, 0.0002128 * 1.26, ref, now).ok, false);
  assert.equal(checkTick(ROBO, 0.0002128 * 0.74, ref, now).ok, false);
});

test("reference of another pair or stale reference does not veto", () => {
  const now = Date.now();
  assert.equal(checkTick(ROBO, 0.00317, { pair: PENGU, price: 0.00317, at: now }, now).ok, true);
  assert.equal(checkTick(ROBO, 0.0003, { pair: ROBO, price: 0.0002128, at: now - 60_000 }, now).ok, true);
  assert.equal(checkTick(ROBO, 0, null, now).ok, false);
});

test("async result from a previous pair is not applied to the new active pair", () => {
  assert.equal(samePair(PENGU, ROBO), false);
  assert.equal(samePair(ROBO, ROBO), true);
  assert.equal(samePair("", ""), false);
});

test("on-chain candles disagreeing with DexScreener by >25% are flagged", () => {
  assert.equal(candlesDisagreeWithDex([{ c: 0.00021 }, { c: 0.00313 }], 0.0002128), true);
  assert.equal(candlesDisagreeWithDex([{ c: 0.00021 }, { c: 0.000215 }], 0.0002128), false);
});
