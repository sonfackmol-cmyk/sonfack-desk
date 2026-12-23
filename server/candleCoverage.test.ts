import test from "node:test";
import assert from "node:assert/strict";
import { passesTradingHardFilters, pickCachedCandles, rankCandlePriority } from "./candleCoverage.ts";
import type { OhlcvCandle } from "./market.ts";

const NOW = 1_798_040_000_000;
const MIN = 60_000;
const nowMin = Math.floor(NOW / MIN);

function series(n: number, price: number, endOffsetMin = 0): OhlcvCandle[] {
  const out: OhlcvCandle[] = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const m = nowMin - endOffsetMin - i;
    out.push({ t: m * MIN, o: price, h: price, l: price, c: price, v: 0 });
  }
  return out;
}

test("hard filters: liquidity >= 40k, age >= 60 min, h1 volume >= 20k", () => {
  assert.equal(passesTradingHardFilters({ liquidityUsd: 40_000, pairAgeMinutes: 60, volumeH1: 20_000 }), true);
  assert.equal(passesTradingHardFilters({ liquidityUsd: 39_999, pairAgeMinutes: 600, volumeH1: 90_000 }), false);
  assert.equal(passesTradingHardFilters({ liquidityUsd: 90_000, pairAgeMinutes: 21, volumeH1: 90_000 }), false);
  assert.equal(passesTradingHardFilters({ liquidityUsd: 90_000, pairAgeMinutes: null, volumeH1: 90_000 }), false);
  assert.equal(passesTradingHardFilters({ liquidityUsd: 90_000, pairAgeMinutes: 600, volumeH1: 19_000 }), false);
});

test("priority: open position first, then hard-filter pairs by h1 volume, then the rest", () => {
  const pairs = [
    { pairAddress: "young", liquidityUsd: 50_000, pairAgeMinutes: 10, volumeH1: 500_000 },
    { pairAddress: "lowliq", liquidityUsd: 20_000, pairAgeMinutes: 900, volumeH1: 400_000 },
    { pairAddress: "eligA", liquidityUsd: 60_000, pairAgeMinutes: 900, volumeH1: 30_000 },
    { pairAddress: "pos", liquidityUsd: 10_000, pairAgeMinutes: 5, volumeH1: 1_000 },
    { pairAddress: "eligB", liquidityUsd: 60_000, pairAgeMinutes: 900, volumeH1: 80_000 },
  ];
  const order = rankCandlePriority(pairs, "pos").map((p) => p.pairAddress);
  assert.deepEqual(order, ["pos", "eligB", "eligA", "young", "lowliq"]);
  const noPos = rankCandlePriority(pairs).map((p) => p.pairAddress);
  assert.deepEqual(noPos, ["eligB", "eligA", "young", "lowliq", "pos"]);
  assert.equal(new Set(order).size, order.length);
});

test("cached sampled candles are returned for a pair with no on-chain series", () => {
  const pick = pickCachedCandles(null, series(30, 1.0), NOW, 1.01, NOW);
  assert.ok(pick);
  assert.equal(pick!.candles.length, 30);
  assert.equal(pick!.src, "dexscreener-sampled");
});

test("longer sampled series replaces a short on-chain series that ends now", () => {
  const rpc = { candles: series(3, 1.0), src: "solana-rpc", fetchedAt: NOW };
  const pick = pickCachedCandles(rpc, series(28, 1.0), NOW, 1.0, NOW);
  assert.ok(pick);
  assert.equal(pick!.candles.length, 28);
  assert.equal(pick!.src, "dexscreener-sampled");
});

test("long on-chain series is kept and extended by later sampled minutes", () => {
  const rpc = { candles: series(30, 1.0, 2), src: "solana-rpc", fetchedAt: NOW - 120_000 };
  const pick = pickCachedCandles(rpc, series(10, 1.0), NOW, 1.0, NOW);
  assert.ok(pick);
  assert.equal(pick!.src, "solana-rpc");
  assert.equal(pick!.candles.length, 32);
  assert.equal(pick!.candles[pick!.candles.length - 1].t, nowMin * MIN);
});

test("price guard: on-chain and sampled series >25% off DexScreener are rejected", () => {
  const badRpc = { candles: series(30, 2.0), src: "solana-rpc", fetchedAt: NOW };
  assert.equal(pickCachedCandles(badRpc, [], null, 1.0, NOW), null);
  assert.equal(pickCachedCandles(null, series(30, 0.5), NOW, 1.0, NOW), null);
  const good = pickCachedCandles(badRpc, series(25, 1.05), NOW, 1.0, NOW);
  assert.ok(good);
  assert.equal(good!.src, "dexscreener-sampled");
  assert.equal(good!.candles.length, 25);
});

test("freshness: series whose newest candle is older than 4 minutes are dropped", () => {
  assert.equal(pickCachedCandles(null, series(30, 1.0, 6), NOW, 1.0, NOW), null);
  const staleRpc = { candles: series(30, 1.0, 10), src: "solana-rpc", fetchedAt: NOW - 600_000 };
  const pick = pickCachedCandles(staleRpc, series(22, 1.0), NOW, 1.0, NOW);
  assert.ok(pick);
  assert.equal(pick!.candles[pick!.candles.length - 1].t, nowMin * MIN);
});

test("no fabrication: empty inputs give nothing", () => {
  assert.equal(pickCachedCandles(null, [], null, 1.0, NOW), null);
});
