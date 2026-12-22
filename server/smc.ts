import type { MarketTrade, SignalState } from "./types.ts";

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface SwingPoint {
  index: number;
  t: number;
  price: number;
  kind: "high" | "low";
}

export interface LiquidityZone {
  kind: "equal_lows" | "equal_highs" | "swing_low" | "swing_high";
  price: number;
  touches: number;
  index: number;
}

export interface SweepEvent {
  direction: "bullish" | "bearish";
  sweptLevel: number;
  extremePrice: number;
  reclaimPrice: number;
  sweepIndex: number;
  reclaimIndex: number;
  depthPct: number;
  rejectionRatio: number;
  validReclaim: boolean;
}

export interface MssEvent {
  direction: "bullish" | "bearish";
  brokenLevel: number;
  breakIndex: number;
  displacementRatio: number;
  confirmed: boolean;
}

export interface FairValueGap {
  direction: "bullish" | "bearish";
  index: number;
  createdAt: number;
  upper: number;
  lower: number;
  midpoint: number;
  width: number;
  widthPct: number;
  mitigationPct: number;
  retested: boolean;
  invalidated: boolean;
}

export interface VolumeConfirmation {
  relativeVolume: number;
  volumeExpansion: boolean;
  buySellRatio: number;
  txFrequencyPerMin: number;
  cvdUsd: number;
  priceVolumeDivergence: boolean;
  ammDepthOk: boolean;
  confirmed: boolean;
}

export interface SmcConfig {
  swingLookback: number;
  atrPeriod: number;
  minSwingAtrMult: number;
  equalLevelTolerancePct: number;
  maxSpikeAtrMult: number;
  minDisplacementBodyMult: number;
  minFvgWidthPct: number;
  minFvgAtrMult: number;
  maxChaseAboveFvgPct: number;
  minRelativeVolume: number;
  stopBufferAtrMult: number;
  minRiskReward: number;
}

export const DEFAULT_SMC_CONFIG: SmcConfig = {
  swingLookback: 2,
  atrPeriod: 14,
  minSwingAtrMult: 0.35,
  equalLevelTolerancePct: 0.006,
  maxSpikeAtrMult: 6.5,
  minDisplacementBodyMult: 1.25,
  minFvgWidthPct: 0.0015,
  minFvgAtrMult: 0.2,
  maxChaseAboveFvgPct: 0.035,
  minRelativeVolume: 1.1,
  stopBufferAtrMult: 0.35,
  minRiskReward: 1.5,
};

export interface SmcAnalysis {
  timeframe: "1m" | "3m" | "5m" | "15m" | "1h";
  direction: "bullish" | "bearish" | "neutral";
  state: SignalState;
  atr: number;
  swings: SwingPoint[];
  structureTag: "HH_HL" | "LH_LL" | "CHoCH_BULL" | "CHoCH_BEAR" | "RANGE";
  liquidityZones: LiquidityZone[];
  sweep: SweepEvent | null;
  mss: MssEvent | null;
  bos: boolean;
  fvg: FairValueGap | null;
  retest: boolean;
  chased: boolean;
  volume: VolumeConfirmation;
  entryZone: { low: number; mid: number; high: number } | null;
  invalidation: number | null;
  targetPrice: number | null;
  riskReward: number;
  technicalConfidence: number;
  // CHIEF 100-pt sub-scores (max 60 pts from SIGNAL):
  scoreLiquidityStructure: number; // 0..25
  scoreMss: number; // 0..15
  scoreFvg: number; // 0..10
  scoreVolume: number; // 0..10
  bearishMssConfirmed: boolean;
  summary: string;
  ts: number;
}

/** Aggregate 1m candles into higher timeframes (3m, 5m, 15m, 1h). */
export function aggregateCandles(candles: Candle[], minutes: number): Candle[] {
  if (minutes <= 1) return candles.map((c) => ({ ...c }));
  const bucketMs = minutes * 60_000;
  const out: Candle[] = [];
  for (const c of candles) {
    const bt = Math.floor(c.t / bucketMs) * bucketMs;
    const prev = out[out.length - 1];
    if (prev && prev.t === bt) {
      prev.h = Math.max(prev.h, c.h);
      prev.l = Math.min(prev.l, c.l);
      prev.c = c.c;
      prev.v += c.v;
    } else {
      out.push({ t: bt, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v });
    }
  }
  return out;
}

/** Never use an unfinished candle as a confirmed candle-close signal (Spec 11.1). */
export function closedCandlesOnly(candles: Candle[], excludeLast = true): Candle[] {
  if (!excludeLast || candles.length <= 1) return candles.slice();
  return candles.slice(0, -1);
}

/** Average True Range over closed candles. */
export function calcAtr(candles: Candle[], period = 14): number {
  if (candles.length < 2) {
    const c = candles[0];
    return c ? Math.max(c.h - c.l, c.c * 0.005) : 0;
  }
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(cur.h - cur.l, Math.abs(cur.h - prev.c), Math.abs(cur.l - prev.c));
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  const avg = slice.reduce((s, v) => s + v, 0) / Math.max(1, slice.length);
  const lastPrice = candles[candles.length - 1].c;
  return avg > 0 ? avg : lastPrice * 0.005;
}

/** Detect meaningful swing highs and lows using pivot lookback + ATR significance filter. */
export function detectSwings(candles: Candle[], lookback = 2, minAtr = 0): SwingPoint[] {
  const swings: SwingPoint[] = [];
  if (candles.length < lookback * 2 + 1) return swings;
  for (let i = lookback; i < candles.length - lookback; i += 1) {
    const cur = candles[i];
    let isHigh = true;
    let isLow = true;
    let localMin = cur.l;
    let localMax = cur.h;
    for (let j = i - lookback; j <= i + lookback; j += 1) {
      if (j === i) continue;
      if (candles[j].h >= cur.h) isHigh = false;
      if (candles[j].l <= cur.l) isLow = false;
      if (candles[j].l < localMin) localMin = candles[j].l;
      if (candles[j].h > localMax) localMax = candles[j].h;
    }
    if (isHigh && cur.h - localMin >= minAtr) {
      swings.push({ index: i, t: cur.t, price: cur.h, kind: "high" });
    }
    if (isLow && localMax - cur.l >= minAtr) {
      swings.push({ index: i, t: cur.t, price: cur.l, kind: "low" });
    }
  }
  return swings;
}

/** Identify equal highs/lows and previous swing liquidity zones. */
export function detectLiquidityZones(swings: SwingPoint[], tolerancePct = 0.006): LiquidityZone[] {
  const zones: LiquidityZone[] = [];
  const lows = swings.filter((s) => s.kind === "low");
  const highs = swings.filter((s) => s.kind === "high");

  const cluster = (pts: SwingPoint[], kindEq: "equal_lows" | "equal_highs", kindSingle: "swing_low" | "swing_high") => {
    const used = new Set<number>();
    for (let i = 0; i < pts.length; i += 1) {
      if (used.has(i)) continue;
      const group = [pts[i]];
      used.add(i);
      for (let j = i + 1; j < pts.length; j += 1) {
        if (used.has(j)) continue;
        if (Math.abs(pts[j].price - pts[i].price) / Math.max(1e-12, pts[i].price) <= tolerancePct) {
          group.push(pts[j]);
          used.add(j);
        }
      }
      const avg = group.reduce((s, p) => s + p.price, 0) / group.length;
      const latest = group[group.length - 1];
      zones.push({
        kind: group.length >= 2 ? kindEq : kindSingle,
        price: avg,
        touches: group.length,
        index: latest.index,
      });
    }
  };
  cluster(lows, "equal_lows", "swing_low");
  cluster(highs, "equal_highs", "swing_high");
  return zones;
}

/**
 * Detect a bullish liquidity sweep + reclaim (Spec 11.4):
 * 1. Meaningful swing low exists before the sweep.
 * 2. Price wicks/moves below that low.
 * 3. Movement is not an unreliable data spike (bounded by maxSpikeAtrMult).
 * 4. Price reclaims above the swept low (same candle or within 2 bars) with rejection.
 */
export function detectBullishSweep(
  candles: Candle[],
  swings: SwingPoint[],
  atr: number,
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
): SweepEvent | null {
  const lows = swings.filter((s) => s.kind === "low");
  if (lows.length === 0 || candles.length < 6) return null;
  const searchStart = Math.max(0, candles.length - 22);

  for (let i = candles.length - 1; i >= searchStart; i -= 1) {
    const c = candles[i];
    const priorLows = lows.filter((s) => s.index < i - 1);
    if (priorLows.length === 0) continue;
    const targetLow = priorLows[priorLows.length - 1];
    if (c.l >= targetLow.price) continue;

    const sweepDepth = targetLow.price - c.l;
    if (atr > 0 && sweepDepth > atr * cfg.maxSpikeAtrMult) continue;
    const depthPct = sweepDepth / Math.max(1e-12, targetLow.price);
    if (depthPct < 0.0005) continue;

    for (let r = i; r <= Math.min(candles.length - 1, i + 2); r += 1) {
      const rc = candles[r];
      if (rc.c > targetLow.price) {
        const range = Math.max(1e-12, c.h - c.l);
        const lowerWick = Math.min(c.o, c.c) - c.l;
        const rejectionRatio = lowerWick / range;
        const validReclaim = rc.c > targetLow.price && (rejectionRatio >= 0.25 || rc.c > rc.o);
        if (validReclaim) {
          return {
            direction: "bullish",
            sweptLevel: targetLow.price,
            extremePrice: c.l,
            reclaimPrice: rc.c,
            sweepIndex: i,
            reclaimIndex: r,
            depthPct,
            rejectionRatio,
            validReclaim: true,
          };
        }
      }
    }
  }
  return null;
}

/** Detect bullish MSS + displacement after a liquidity sweep (Spec 11.6). */
export function detectBullishMss(
  candles: Candle[],
  swings: SwingPoint[],
  sweep: SweepEvent | null,
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
): MssEvent | null {
  if (!sweep) return null;
  const avgBody =
    candles
      .slice(Math.max(0, sweep.sweepIndex - 12), sweep.sweepIndex + 1)
      .reduce((s, c) => s + Math.abs(c.c - c.o), 0) / Math.max(1, Math.min(13, sweep.sweepIndex + 1));

  const priorHighs = swings.filter(
    (s) => s.kind === "high" && s.index < sweep.reclaimIndex && s.index >= Math.max(0, sweep.sweepIndex - 18),
  );
  const fallbackHigh =
    priorHighs.length > 0
      ? priorHighs[priorHighs.length - 1].price
      : Math.max(...candles.slice(Math.max(0, sweep.sweepIndex - 6), sweep.sweepIndex).map((c) => c.h));
  if (!(fallbackHigh > 0)) return null;

  for (let i = sweep.reclaimIndex; i < candles.length; i += 1) {
    const c = candles[i];
    const body = c.c - c.o;
    const dispRatio = avgBody > 0 ? body / avgBody : body > 0 ? 1.5 : 0;
    if (c.c > fallbackHigh && body > 0 && dispRatio >= cfg.minDisplacementBodyMult) {
      return {
        direction: "bullish",
        brokenLevel: fallbackHigh,
        breakIndex: i,
        displacementRatio: dispRatio,
        confirmed: true,
      };
    }
  }
  return null;
}

/** Detect confirmed Bearish MSS on closed candles (for Exit Strategy C). */
export function detectBearishMss(
  candles: Candle[],
  swings: SwingPoint[],
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
): MssEvent | null {
  if (candles.length < 8) return null;
  const lows = swings.filter((s) => s.kind === "low" && s.index < candles.length - 1);
  if (lows.length === 0) return null;
  const lastSwingLow = lows[lows.length - 1];
  const avgBody =
    candles.slice(-14, -1).reduce((s, c) => s + Math.abs(c.c - c.o), 0) / Math.max(1, Math.min(13, candles.length - 1));

  const recentStart = Math.max(lastSwingLow.index + 1, candles.length - 4);
  for (let i = recentStart; i < candles.length; i += 1) {
    const c = candles[i];
    const body = c.o - c.c;
    const dispRatio = avgBody > 0 ? body / avgBody : 0;
    if (c.c < lastSwingLow.price && body > 0 && dispRatio >= cfg.minDisplacementBodyMult) {
      return {
        direction: "bearish",
        brokenLevel: lastSwingLow.price,
        breakIndex: i,
        displacementRatio: dispRatio,
        confirmed: true,
      };
    }
  }
  return null;
}

/**
 * Detect Fair Value Gaps (Spec 11.7):
 * Bullish FVG: Candle 1 high < Candle 3 low.
 */
export function detectBullishFvg(
  candles: Candle[],
  fromIndex: number,
  atr: number,
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
): FairValueGap | null {
  const start = Math.max(2, fromIndex);
  let best: FairValueGap | null = null;

  for (let i = start; i < candles.length; i += 1) {
    const c1 = candles[i - 2];
    const c3 = candles[i];
    if (c1.h < c3.l) {
      const lower = c1.h;
      const upper = c3.l;
      const width = upper - lower;
      const midpoint = (upper + lower) / 2;
      const widthPct = width / Math.max(1e-12, midpoint);
      if (widthPct < cfg.minFvgWidthPct) continue;
      if (atr > 0 && width < atr * cfg.minFvgAtrMult) continue;

      let minLowAfter = Infinity;
      let invalidated = false;
      let retested = false;
      for (let j = i + 1; j < candles.length; j += 1) {
        const cj = candles[j];
        if (cj.l <= upper) {
          retested = true;
          if (cj.l < minLowAfter) minLowAfter = cj.l;
        }
        if (cj.c < lower) {
          invalidated = true;
        }
      }
      const mitigationPct =
        minLowAfter === Infinity ? 0 : Math.max(0, Math.min(100, ((upper - Math.max(lower, minLowAfter)) / width) * 100));

      best = {
        direction: "bullish",
        index: i,
        createdAt: c3.t,
        upper,
        lower,
        midpoint,
        width,
        widthPct,
        mitigationPct,
        retested,
        invalidated,
      };
    }
  }
  return best;
}

/** Volume & order-flow confirmation using real candle volume + real pool swaps (Spec 11.9). */
export function evaluateVolumeConfirmation(
  candles: Candle[],
  trades: MarketTrade[],
  liquidityUsd: number,
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
): VolumeConfirmation {
  const vols = candles.map((c) => c.v).filter((v) => v >= 0);
  const recentVol = vols.slice(-3).reduce((s, v) => s + v, 0) / Math.max(1, Math.min(3, vols.length));
  const baseVol = vols.slice(-20, -3).reduce((s, v) => s + v, 0) / Math.max(1, Math.min(17, Math.max(0, vols.length - 3)));
  const relativeVolume = baseVol > 0 ? recentVol / baseVol : recentVol > 0 ? 1.2 : 0;
  const volumeExpansion = relativeVolume >= cfg.minRelativeVolume;

  let buyUsd = 0;
  let sellUsd = 0;
  let buyCount = 0;
  let sellCount = 0;
  for (const t of trades) {
    if (t.side === "buy") {
      buyUsd += t.sizeUsd;
      buyCount += 1;
    } else {
      sellUsd += t.sizeUsd;
      sellCount += 1;
    }
  }
  const cvdUsd = buyUsd - sellUsd;
  const buySellRatio = sellCount > 0 ? buyCount / sellCount : buyCount > 0 ? 2 : 1;

  let txFrequencyPerMin = 0;
  if (trades.length >= 2) {
    const spanMin = Math.max(1, (trades[0].ts - trades[trades.length - 1].ts) / 60_000);
    txFrequencyPerMin = trades.length / spanMin;
  }

  const c0 = candles[Math.max(0, candles.length - 4)];
  const cLast = candles[candles.length - 1];
  const priceUp = c0 && cLast ? cLast.c > c0.c : false;
  const priceVolumeDivergence = priceUp && baseVol > 0 && relativeVolume < 0.65;

  const ammDepthOk = liquidityUsd >= 1000;
  const buyFlowPositive = trades.length === 0 ? volumeExpansion : buyUsd >= sellUsd * 0.9 || buySellRatio >= 1.0;
  const confirmed = ammDepthOk && (volumeExpansion || buyFlowPositive) && !priceVolumeDivergence;

  return {
    relativeVolume,
    volumeExpansion,
    buySellRatio,
    txFrequencyPerMin,
    cvdUsd,
    priceVolumeDivergence,
    ammDepthOk,
    confirmed,
  };
}

/**
 * Full PUMPYEAR SMC analysis on closed candles.
 * Pipeline: LIQUIDITY SWEEP -> RECLAIM -> MSS -> DISPLACEMENT -> FVG -> FVG RETEST -> VOLUME CONFIRMATION.
 */
export function analyzeSMC(
  rawCandles: Candle[],
  livePrice: number,
  trades: MarketTrade[],
  liquidityUsd: number,
  timeframe: "1m" | "3m" | "5m" | "15m" | "1h" = "1m",
  cfg: SmcConfig = DEFAULT_SMC_CONFIG,
  excludeUnfinished = true,
): SmcAnalysis {
  const now = Date.now();
  const candles = closedCandlesOnly(rawCandles, excludeUnfinished);
  const volume = evaluateVolumeConfirmation(candles, trades, liquidityUsd, cfg);

  if (candles.length < 10) {
    return {
      timeframe,
      direction: "neutral",
      state: "NO_SETUP",
      atr: 0,
      swings: [],
      structureTag: "RANGE",
      liquidityZones: [],
      sweep: null,
      mss: null,
      bos: false,
      fvg: null,
      retest: false,
      chased: false,
      volume,
      entryZone: null,
      invalidation: null,
      targetPrice: null,
      riskReward: 0,
      technicalConfidence: 0,
      scoreLiquidityStructure: 0,
      scoreMss: 0,
      scoreFvg: 0,
      scoreVolume: 0,
      bearishMssConfirmed: false,
      summary: "Insufficient closed " + timeframe + " candles (" + candles.length + "/10)",
      ts: now,
    };
  }

  const atr = calcAtr(candles, cfg.atrPeriod);
  const swings = detectSwings(candles, cfg.swingLookback, atr * cfg.minSwingAtrMult);
  const liquidityZones = detectLiquidityZones(swings, cfg.equalLevelTolerancePct);

  const highs = swings.filter((s) => s.kind === "high");
  const lows = swings.filter((s) => s.kind === "low");
  let structureTag: SmcAnalysis["structureTag"] = "RANGE";
  let bos = false;
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
    const hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
    const lh = highs[highs.length - 1].price < highs[highs.length - 2].price;
    const ll = lows[lows.length - 1].price < lows[lows.length - 2].price;
    if (hh && hl) {
      structureTag = "HH_HL";
      bos = true;
    } else if (lh && ll) {
      structureTag = "LH_LL";
    }
  }

  const sweep = detectBullishSweep(candles, swings, atr, cfg);
  const mss = detectBullishMss(candles, swings, sweep, cfg);
  const bearishMss = detectBearishMss(candles, swings, cfg);

  if (mss?.confirmed) structureTag = "CHoCH_BULL";
  else if (bearishMss?.confirmed) structureTag = "CHoCH_BEAR";

  const fvg = mss ? detectBullishFvg(candles, Math.max(2, sweep!.sweepIndex), atr, cfg) : null;

  const refPrice = livePrice > 0 ? livePrice : candles[candles.length - 1].c;
  const inFvgNow = fvg && !fvg.invalidated ? refPrice <= fvg.upper * 1.005 && refPrice >= fvg.lower * 0.995 : false;
  const retest = Boolean(fvg && !fvg.invalidated && (fvg.retested || inFvgNow));
  const chased = Boolean(fvg && !fvg.invalidated && refPrice > fvg.upper * (1 + cfg.maxChaseAboveFvgPct));

  const invalidation = sweep ? Math.max(1e-12, sweep.extremePrice - atr * cfg.stopBufferAtrMult) : null;

  let targetPrice: number | null = null;
  let riskReward = 0;
  if (invalidation && refPrice > invalidation) {
    const riskDist = refPrice - invalidation;
    const upperZones = liquidityZones
      .filter((z) => (z.kind === "equal_highs" || z.kind === "swing_high") && z.price > refPrice + riskDist * cfg.minRiskReward)
      .sort((a, b) => a.price - b.price);
    targetPrice = upperZones.length > 0 ? upperZones[0].price : refPrice + riskDist * 2.2;
    riskReward = (targetPrice - refPrice) / riskDist;
  }

  let scoreLiquidityStructure = 0;
  if (liquidityZones.length > 0) scoreLiquidityStructure += 6;
  if (sweep?.validReclaim) scoreLiquidityStructure += 14;
  if (bos || structureTag === "HH_HL" || structureTag === "CHoCH_BULL") scoreLiquidityStructure += 5;

  let scoreMss = 0;
  if (mss?.confirmed) {
    scoreMss = Math.min(15, Math.round(10 + Math.min(5, (mss.displacementRatio - 1) * 5)));
  }

  let scoreFvg = 0;
  if (fvg && !fvg.invalidated) {
    scoreFvg += 5;
    if (retest) scoreFvg += 5;
  }

  let scoreVolume = 0;
  if (volume.ammDepthOk) scoreVolume += 3;
  if (volume.volumeExpansion) scoreVolume += 4;
  if (volume.cvdUsd > 0 || volume.buySellRatio >= 1.1) scoreVolume += 3;
  if (volume.priceVolumeDivergence) scoreVolume = Math.max(0, scoreVolume - 4);

  const technicalConfidence = Math.min(
    100,
    Math.round(((scoreLiquidityStructure + scoreMss + scoreFvg + scoreVolume) / 60) * 100),
  );

  let state: SignalState = "NO_SETUP";
  let direction: SmcAnalysis["direction"] = "neutral";
  let summary = "No SMC sweep/MSS on " + timeframe;

  if (fvg?.invalidated) {
    state = "INVALIDATED";
    summary = "Bullish FVG invalidated below " + fvg.lower.toPrecision(4);
  } else if (sweep?.validReclaim && mss?.confirmed && fvg && !fvg.invalidated && retest && !chased && volume.confirmed) {
    state = "BULLISH_SETUP";
    direction = "bullish";
    summary =
      "BULLISH SMC: Sweep+Reclaim -> MSS (" +
      mss.displacementRatio.toFixed(1) +
      "x) -> FVG retest + Vol " +
      volume.relativeVolume.toFixed(1) +
      "x (R:R " +
      riskReward.toFixed(1) +
      ")";
  } else if (sweep?.validReclaim && mss?.confirmed) {
    state = "WAIT";
    direction = "bullish";
    const missing = !fvg
      ? "awaiting FVG"
      : chased
        ? "price chased above FVG"
        : !retest
          ? "awaiting FVG retest"
          : "awaiting volume confirm";
    summary = "Sweep+MSS confirmed, " + missing;
  } else if (sweep?.validReclaim) {
    state = "WAIT";
    direction = "bullish";
    summary = "Downside sweep & reclaim at " + sweep.sweptLevel.toPrecision(4) + "; awaiting bullish MSS";
  } else if (bearishMss?.confirmed) {
    state = "BEARISH_SETUP";
    direction = "bearish";
    summary = "Bearish MSS below " + bearishMss.brokenLevel.toPrecision(4) + " (exit bias only, spot)";
  }

  return {
    timeframe,
    direction,
    state,
    atr,
    swings,
    structureTag,
    liquidityZones,
    sweep,
    mss,
    bos,
    fvg,
    retest,
    chased,
    volume,
    entryZone: fvg ? { low: fvg.lower, mid: fvg.midpoint, high: fvg.upper } : null,
    invalidation,
    targetPrice,
    riskReward,
    technicalConfidence,
    scoreLiquidityStructure,
    scoreMss,
    scoreFvg,
    scoreVolume,
    bearishMssConfirmed: Boolean(bearishMss?.confirmed),
    summary,
    ts: now,
  };
}
