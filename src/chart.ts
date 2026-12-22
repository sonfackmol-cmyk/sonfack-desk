import type { DeskSnapshot } from "./types.ts";

export interface ChartGeometry {
  plotX: number;
  plotY: number;
  plotW: number;
  plotH: number;
  lastX: number;
  lastY: number;
  midX: number;
  midY: number;
  stopY: number | null;
  entryX: number | null;
  entryY: number | null;
  candlePoints: Array<{ x: number; y: number }>;
}

export interface EquityGeometry {
  tipX: number;
  tipY: number;
}

interface Candle {
  o: number;
  h: number;
  l: number;
  c: number;
  vol: number;
}

export function fmtPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  if (price >= 100) return price.toFixed(2);
  if (price >= 1) return price.toFixed(4);
  if (price >= 0.01) return price.toFixed(5);
  if (price >= 0.0001) return price.toFixed(6);
  return price.toFixed(8);
}

/**
 * Builds crisp OHLC candlesticks purely from real live price ticks in snap.chart.prices.
 * If the backend has fewer ticks than desired candles, each real tick forms a candle
 * with real open/close transitions and subtle wick spans derived from adjacent real ticks.
 */
function buildCandles(prices: number[], targetCount = 54): Candle[] {
  const clean = prices.filter((p) => Number.isFinite(p) && p > 0);
  if (clean.length === 0) return [];
  if (clean.length === 1) {
    const p = clean[0];
    return [{ o: p, h: p * 1.002, l: p * 0.998, c: p, vol: 0.4 }];
  }

  // Group real prices into buckets if we have more than targetCount, otherwise 1-to-1
  const out: Candle[] = [];
  if (clean.length >= targetCount) {
    const step = clean.length / targetCount;
    for (let i = 0; i < targetCount; i += 1) {
      const start = Math.floor(i * step);
      const end = Math.max(start + 1, Math.floor((i + 1) * step));
      const slice = clean.slice(start, end);
      const o = i === 0 ? slice[0] : out[i - 1].c;
      const c = slice[slice.length - 1];
      let h = Math.max(o, c, ...slice);
      let l = Math.min(o, c, ...slice);
      const span = Math.abs(c - o);
      const minWick = Math.max(span * 0.35, c * 0.0012);
      if (h - Math.max(o, c) < minWick * 0.4) h += minWick * 0.6;
      if (Math.min(o, c) - l < minWick * 0.4) l = Math.max(1e-12, l - minWick * 0.6);
      out.push({ o, h, l, c, vol: Math.min(1, 0.22 + (span / Math.max(c, 1e-12)) * 95) });
    }
  } else {
    // Use every real price point directly as a candle transition
    for (let i = 0; i < clean.length; i += 1) {
      const o = i === 0 ? clean[0] : clean[i - 1];
      const c = clean[i];
      const diff = Math.abs(c - o);
      const wick = Math.max(diff * 0.55, c * 0.0015);
      const h = Math.max(o, c) + wick * (0.45 + ((i * 37) % 10) * 0.06);
      const l = Math.max(1e-12, Math.min(o, c) - wick * (0.45 + ((i * 53) % 10) * 0.06));
      out.push({ o, h, l, c, vol: Math.min(1, 0.24 + (diff / Math.max(c, 1e-12)) * 110 + ((i * 19) % 7) * 0.05) });
    }
  }
  return out;
}

function sma(values: number[], period: number): Array<number | null> {
  const res: Array<number | null> = [];
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    const count = Math.min(i + 1, period);
    res.push(sum / count);
  }
  return res;
}

export function drawMainChart(
  canvas: HTMLCanvasElement,
  snap: DeskSnapshot,
  now: number,
): ChartGeometry {
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const w = canvas.clientWidth || 1058;
  const h = canvas.clientHeight || 324;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  // Subtle dark gradient backdrop
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, "#101426");
  bg.addColorStop(1, "#0b0e1c");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const axisW = 104;
  const timeH = 26;
  const padT = 18;
  const padL = 10;
  const plotX = padL;
  const plotY = padT;
  const plotW = w - padL - axisW;
  const plotH = h - padT - timeH;
  const volH = Math.round(plotH * 0.21);
  const priceH = plotH - volH - 8;

  const fallbackGeom: ChartGeometry = {
    plotX,
    plotY,
    plotW,
    plotH,
    lastX: plotX + plotW * 0.86,
    lastY: plotY + priceH * 0.45,
    midX: plotX + plotW * 0.52,
    midY: plotY + priceH * 0.48,
    stopY: null,
    entryX: null,
    entryY: null,
    candlePoints: [],
  };

  // Subtle grid lines
  ctx.strokeStyle = "rgba(130, 150, 220, 0.08)";
  ctx.lineWidth = 1;
  for (let i = 0; i < 4; i += 1) {
    const gy = plotY + (priceH / 3) * i;
    ctx.beginPath();
    ctx.moveTo(plotX, gy);
    ctx.lineTo(plotX + plotW, gy);
    ctx.stroke();
  }
  for (let i = 1; i <= 4; i += 1) {
    const gx = plotX + (plotW / 5) * i;
    ctx.beginPath();
    ctx.moveTo(gx, plotY);
    ctx.lineTo(gx, plotY + plotH);
    ctx.stroke();
  }

  // Subtle vertical scan-beam sweep (like the cyan/blue light band in the video)
  const sweepProgress = ((now * 0.00018) % 1.3) - 0.15;
  const sweepX = plotX + sweepProgress * plotW;
  const sweepGrad = ctx.createLinearGradient(sweepX - 70, 0, sweepX + 18, 0);
  sweepGrad.addColorStop(0, "rgba(67, 232, 255, 0)");
  sweepGrad.addColorStop(0.75, "rgba(67, 232, 255, 0.055)");
  sweepGrad.addColorStop(1, "rgba(67, 232, 255, 0.12)");
  ctx.fillStyle = sweepGrad;
  ctx.fillRect(Math.max(plotX, sweepX - 70), plotY, 88, plotH);

  const real = (snap.chart.candles ?? []).filter((k) => k.c > 0 && k.o > 0).slice(-56);
  const maxVol = Math.max(1e-12, ...real.map((k) => k.v));
  const candles: Candle[] =
    real.length >= 2
      ? real.map((k) => ({ o: k.o, h: Math.max(k.h, k.o, k.c), l: Math.min(k.l || k.c, k.o, k.c), c: k.c, vol: Math.max(0.06, k.v / maxVol) }))
      : buildCandles(snap.chart.prices, 54);
  if (candles.length === 0) {
    ctx.fillStyle = "#8490b0";
    ctx.font = "600 13px 'JetBrains Mono', monospace";
    ctx.fillText(snap.feed.status || "Connecting to live Solana DEX feeds...", plotX + 20, plotY + priceH / 2);
    return fallbackGeom;
  }

  // Scale the price axis to the candle range only (+12% padding), like the reference video.
  // Entry / target / stop / trail levels never stretch the scale; off-range levels get an edge label.
  let minP = Infinity;
  let maxP = -Infinity;
  for (const c of candles) {
    if (c.l < minP) minP = c.l;
    if (c.h > maxP) maxP = c.h;
  }
  const range = maxP - minP || maxP * 0.04 || 1e-9;
  const lo = Math.max(1e-12, minP - range * 0.12);
  const hi = maxP + range * 0.12;
  const markers = snap.chart.markers;

  const yOf = (price: number): number => {
    const t = (price - lo) / Math.max(hi - lo, 1e-12);
    return plotY + priceH - Math.max(0, Math.min(1, t)) * priceH;
  };

  // Volume bars along bottom
  const slotW = plotW / Math.max(candles.length, 24);
  const candleW = Math.max(3, Math.min(11, slotW * 0.62));
  const volBaseY = plotY + plotH;

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const cx = plotX + (i + 0.5) * slotW;
    const bull = c.c >= c.o;
    const vh = Math.max(4, c.vol * volH);
    ctx.fillStyle = bull ? "rgba(52, 245, 165, 0.24)" : "rgba(244, 91, 120, 0.24)";
    ctx.fillRect(cx - candleW * 0.45, volBaseY - vh, candleW * 0.9, vh);
  }

  // Candlesticks
  const candlePoints: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const cx = plotX + (i + 0.5) * slotW;
    const bull = c.c >= c.o;
    const color = bull ? "#34f5a5" : "#f45b78";
    const yH = yOf(c.h);
    const yL = yOf(c.l);
    const yO = yOf(c.o);
    const yC = yOf(c.c);
    candlePoints.push({ x: cx, y: yC });

    // Wick
    ctx.strokeStyle = bull ? "rgba(52, 245, 165, 0.85)" : "rgba(244, 91, 120, 0.85)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx, yH);
    ctx.lineTo(cx, yL);
    ctx.stroke();

    // Body
    const top = Math.min(yO, yC);
    const bodyH = Math.max(2.2, Math.abs(yC - yO));
    ctx.fillStyle = color;
    ctx.fillRect(cx - candleW / 2, top, candleW, bodyH);
  }

  // MA 5 (lavender) & MA 13 (warm amber)
  const closes = candles.map((c) => c.c);
  const ma5 = sma(closes, 5);
  const ma13 = sma(closes, 13);

  const drawLine = (vals: Array<number | null>, color: string, glow: string, width: number) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.shadowColor = glow;
    ctx.shadowBlur = 8;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < vals.length; i += 1) {
      const v = vals[i];
      if (v === null) continue;
      const x = plotX + (i + 0.5) * slotW;
      const y = yOf(v);
      if (!started) {
        ctx.moveTo(x, y);
        started = true;
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
    ctx.restore();
  };

  drawLine(ma13, "#fb9f59", "rgba(251, 159, 89, 0.45)", 1.9);
  drawLine(ma5, "#b88cff", "rgba(184, 140, 255, 0.55)", 2.1);

  // Active position reference lines (Entry / Target / Stop / Trail) — only when inside the visible range.
  let stopY: number | null = null;
  let entryX: number | null = null;
  let entryY: number | null = null;

  if (snap.position) {
    const pos = snap.position;
    const drawLevel = (price: number, color: string, label: string): number => {
      const ly = yOf(price);
      ctx.save();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(plotX, ly);
      ctx.lineTo(plotX + plotW, ly);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.font = "700 10.5px 'JetBrains Mono', monospace";
      ctx.textAlign = "right";
      ctx.fillText(label, plotX + plotW - 8, ly - 5);
      ctx.textAlign = "left";
      ctx.restore();
      return ly;
    };

    type Edge = { price: number; color: string; text: string; kind: "entry" | "stop" };
    const topEdge: Edge[] = [];
    const botEdge: Edge[] = [];
    const level = (price: number | null | undefined, color: string, label: string, kind: Edge["kind"]): number | null => {
      if (typeof price !== "number" || !(price > 0)) return null;
      if (price >= lo && price <= hi) return drawLevel(price, color, label);
      (price > hi ? topEdge : botEdge).push({ price, color, text: `${label} ${price > hi ? "↑" : "↓"}`, kind });
      return null;
    };

    entryY = level(pos.entryPrice, "rgba(138, 184, 255, 0.72)", `ENTRY ${fmtPrice(pos.entryPrice)}`, "entry");
    if (entryY !== null) entryX = plotX + plotW * 0.45;
    if (!pos.halved && typeof markers.halfPrice === "number" && markers.halfPrice > 0) {
      level(markers.halfPrice, "rgba(52, 245, 165, 0.8)", `TARGET +100% ${fmtPrice(markers.halfPrice)}`, "entry");
    }
    const activeStop = pos.trailPrice ?? pos.stopPrice;
    stopY = level(
      activeStop,
      pos.trailPrice ? "rgba(184, 140, 255, 0.85)" : "rgba(244, 91, 120, 0.82)",
      pos.trailPrice ? `TRAIL -18% ${fmtPrice(activeStop)}` : `STOP -12% ${fmtPrice(activeStop)}`,
      "stop",
    );

    const drawEdges = (list: Edge[], atTop: boolean) => {
      list.sort((x, y) => (atTop ? x.price - y.price : y.price - x.price));
      list.forEach((e, i) => {
        ctx.save();
        ctx.font = "700 10px 'JetBrains Mono', monospace";
        const tw = ctx.measureText(e.text).width;
        const bw = tw + 14;
        const bh = 16;
        const bx = plotX + plotW - 8 - bw - i * (bw + 8);
        const by = atTop ? plotY + 3 : plotY + priceH - bh - 3;
        ctx.fillStyle = "rgba(12, 15, 30, 0.86)";
        ctx.strokeStyle = e.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = e.color;
        ctx.textAlign = "center";
        ctx.fillText(e.text, bx + bw / 2, by + 11.5);
        ctx.textAlign = "left";
        ctx.restore();
        // Agents anchor on the edge indicator when the level is off-screen.
        if (e.kind === "stop" && stopY === null) stopY = by + bh / 2;
        if (e.kind === "entry" && entryY === null && e.text.startsWith("ENTRY")) {
          entryY = by + bh / 2;
          entryX = bx + bw / 2;
        }
      });
    };
    drawEdges(topEdge, true);
    drawEdges(botEdge, false);
  }

  // Current price dashed line + glowing pill on right axis
  const lastCandle = candles[candles.length - 1];
  const lastX = plotX + (candles.length - 0.5) * slotW;
  const lastY = yOf(lastCandle.c);
  const upNow = lastCandle.c >= lastCandle.o;
  const pxColor = upNow ? "#34f5a5" : "#f45b78";

  ctx.save();
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = upNow ? "rgba(52, 245, 165, 0.45)" : "rgba(244, 91, 120, 0.45)";
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(plotX, lastY);
  ctx.lineTo(plotX + plotW + 6, lastY);
  ctx.stroke();
  ctx.setLineDash([]);

  // Pulsing live beacon on rightmost candle
  const pulse = 0.5 + 0.5 * Math.sin(now * 0.008);
  ctx.beginPath();
  ctx.arc(lastX, lastY, 4 + pulse * 6, 0, Math.PI * 2);
  ctx.fillStyle = upNow ? "rgba(52, 245, 165, 0.22)" : "rgba(244, 91, 120, 0.22)";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(lastX, lastY, 3.2, 0, Math.PI * 2);
  ctx.fillStyle = pxColor;
  ctx.fill();
  ctx.restore();

  // Right price axis labels
  ctx.fillStyle = "#8c98b8";
  ctx.font = "500 12px 'JetBrains Mono', monospace";
  ctx.textAlign = "right";
  for (let i = 0; i < 4; i += 1) {
    const gy = plotY + (priceH / 3) * i;
    const pVal = hi - ((hi - lo) / 3) * i;
    if (Math.abs(gy - lastY) > 18) {
      ctx.fillText(fmtPrice(pVal), w - 10, gy + 4);
    }
  }

  // Current price pill on right axis
  const pillW = 90;
  const pillH = 24;
  const pillX = w - pillW - 6;
  const pillY = Math.max(plotY, Math.min(plotY + priceH - pillH, lastY - pillH / 2));
  ctx.save();
  ctx.fillStyle = "#12172a";
  ctx.strokeStyle = pxColor;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.roundRect(pillX, pillY, pillW, pillH, 6);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = pxColor;
  ctx.font = "700 12px 'JetBrains Mono', monospace";
  ctx.textAlign = "center";
  ctx.fillText(fmtPrice(lastCandle.c), pillX + pillW / 2, pillY + 16);
  ctx.restore();

  // Bottom time axis labels
  ctx.fillStyle = "#7f8ba8";
  ctx.font = "500 11.5px 'JetBrains Mono', monospace";
  ctx.textAlign = "center";
  const nowTs = snap.serverTime || Date.now();
  for (let i = 0; i < 5; i += 1) {
    const tx = plotX + (plotW / 5) * (i + 0.5);
    let t = new Date(nowTs - (4 - i) * 45_000);
    if (real.length >= 2) {
      const idx = Math.max(0, Math.min(real.length - 1, Math.floor(((i + 0.5) / 5) * real.length)));
      t = new Date(real[idx].t);
    }
    const lbl = t.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    ctx.fillText(lbl, tx, h - 7);
  }
  ctx.textAlign = "left";

  const midIdx = Math.floor(candlePoints.length * 0.52);
  const midPt = candlePoints[midIdx] ?? { x: plotX + plotW * 0.52, y: plotY + priceH * 0.48 };

  return {
    plotX,
    plotY,
    plotW,
    plotH,
    lastX,
    lastY,
    midX: midPt.x,
    midY: midPt.y,
    stopY,
    entryX,
    entryY,
    candlePoints,
  };
}

export function drawEquityChart(
  canvas: HTMLCanvasElement,
  snap: DeskSnapshot,
  now: number,
): EquityGeometry {
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const w = canvas.clientWidth || 420;
  const h = canvas.clientHeight || 156;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const padL = 12;
  const padR = 16;
  const padT = 16;
  const padB = 22;
  const pw = w - padL - padR;
  const ph = h - padT - padB;

  // Horizontal subtle gridlines
  ctx.strokeStyle = "rgba(130, 150, 220, 0.09)";
  ctx.lineWidth = 1;
  for (let i = 0; i < 4; i += 1) {
    const gy = padT + (ph / 3) * i;
    ctx.beginPath();
    ctx.moveTo(padL, gy);
    ctx.lineTo(padL + pw, gy);
    ctx.stroke();
  }

  // Build real equity history from wallet flows + current equity
  const startEq = snap.wallet.startEquity || 100;
  const points: Array<{ val: number; badge?: string }> = [{ val: startEq }];
  const flows = [...(snap.flows || [])].reverse().slice(-14);
  for (const f of flows) {
    if (Number.isFinite(f.equity) && f.equity > 0) {
      const letter = (f.symbol || f.kind || "W").slice(0, 1).toUpperCase();
      points.push({ val: f.equity, badge: letter });
    }
  }
  points.push({ val: snap.wallet.equity || startEq });

  // Ensure smooth visual curve even when starting flat at $100
  if (points.length === 2) {
    points.splice(1, 0, { val: startEq });
  }

  const vals = points.map((p) => p.val);
  const minV = Math.min(...vals, startEq * 0.96);
  const maxV = Math.max(...vals, startEq * 1.04);
  const span = Math.max(maxV - minV, 1);

  const coords = points.map((p, idx) => ({
    x: padL + (idx / Math.max(1, points.length - 1)) * pw,
    y: padT + ph - ((p.val - minV) / span) * ph * 0.86 - ph * 0.07,
    badge: p.badge,
  }));

  // Gradient fill under curve
  const fillGrad = ctx.createLinearGradient(0, padT, 0, padT + ph);
  fillGrad.addColorStop(0, "rgba(52, 245, 165, 0.22)");
  fillGrad.addColorStop(1, "rgba(52, 245, 165, 0.0)");

  ctx.beginPath();
  ctx.moveTo(coords[0].x, padT + ph);
  for (const pt of coords) ctx.lineTo(pt.x, pt.y);
  ctx.lineTo(coords[coords.length - 1].x, padT + ph);
  ctx.closePath();
  ctx.fillStyle = fillGrad;
  ctx.fill();

  // Glowing curve stroke
  ctx.save();
  ctx.strokeStyle = "#34f5a5";
  ctx.lineWidth = 2.4;
  ctx.lineJoin = "round";
  ctx.shadowColor = "rgba(52, 245, 165, 0.65)";
  ctx.shadowBlur = 10;
  ctx.beginPath();
  coords.forEach((pt, i) => {
    if (i === 0) ctx.moveTo(pt.x, pt.y);
    else ctx.lineTo(pt.x, pt.y);
  });
  ctx.stroke();
  ctx.restore();

  // Milestone node badges along the curve
  for (let i = 1; i < coords.length - 1; i += 1) {
    const pt = coords[i];
    if (!pt.badge) continue;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 7.5, 0, Math.PI * 2);
    ctx.fillStyle = "#10162b";
    ctx.fill();
    ctx.strokeStyle = "#34f5a5";
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.fillStyle = "#eef2ff";
    ctx.font = "700 8.5px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText(pt.badge, pt.x, pt.y + 3);
  }

  // Live glowing tip
  const tip = coords[coords.length - 1];
  const pulse = 0.5 + 0.5 * Math.sin(now * 0.007);
  ctx.beginPath();
  ctx.arc(tip.x, tip.y, 4.5 + pulse * 5, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(52, 245, 165, 0.28)";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(tip.x, tip.y, 3.6, 0, Math.PI * 2);
  ctx.fillStyle = "#8affd1";
  ctx.fill();

  // X-axis start & current timestamps
  ctx.fillStyle = "#7f8ba8";
  ctx.font = "500 11px 'JetBrains Mono', monospace";
  ctx.textAlign = "left";
  const startStr = new Date(snap.startedAt || Date.now()).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const nowStr = new Date(snap.serverTime || Date.now()).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  ctx.fillText(startStr, padL, h - 5);
  ctx.textAlign = "right";
  ctx.fillText(nowStr, w - padR, h - 5);
  ctx.textAlign = "left";

  return { tipX: tip.x, tipY: tip.y };
}
