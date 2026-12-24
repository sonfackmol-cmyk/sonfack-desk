import type { ScalperSnapshot } from "./types.ts";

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

export function fmtPrice(price: number, decimals?: number): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  if (typeof decimals === "number") return price.toFixed(decimals);
  if (price >= 1000) return price.toFixed(2);
  if (price >= 50) return price.toFixed(3);
  return price.toFixed(5);
}

export function drawMainChart(
  canvas: HTMLCanvasElement,
  snap: ScalperSnapshot,
  now: number,
): ChartGeometry {
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const w = Math.max(300, canvas.clientWidth || 1000);
  const h = Math.max(200, canvas.clientHeight || 360);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const padL = 14;
  const padR = 78;
  const padT = 18;
  const padB = 26;
  const plotX = padL;
  const plotY = padT;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const volH = Math.round(plotH * 0.16);
  const priceH = plotH - volH - 8;

  const candles = snap.chart.candles || [];
  const dec = snap.chart.decimals ?? 2;

  // Background grid
  ctx.strokeStyle = "rgba(138, 184, 255, 0.08)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const gy = plotY + (priceH * i) / 4;
    ctx.beginPath();
    ctx.moveTo(plotX, gy);
    ctx.lineTo(plotX + plotW, gy);
    ctx.stroke();
  }

  if (candles.length === 0) {
    ctx.fillStyle = "rgba(180, 198, 232, 0.55)";
    ctx.font = "600 13px 'Inter', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Chargement des bougies 1m réelles...", plotX + plotW / 2, plotY + priceH / 2);
    ctx.textAlign = "left";
    return {
      plotX, plotY, plotW, plotH,
      lastX: plotX + plotW * 0.85, lastY: plotY + priceH * 0.5,
      midX: plotX + plotW * 0.5, midY: plotY + priceH * 0.5,
      stopY: null, entryX: null, entryY: null, candlePoints: [],
    };
  }

  let lo = Infinity;
  let hi = -Infinity;
  let maxVol = 1;
  for (const c of candles) {
    if (c.l < lo) lo = c.l;
    if (c.h > hi) hi = c.h;
    if (c.v > maxVol) maxVol = c.v;
  }
  const m = snap.chart.markers;
  if (m.entryPrice && m.entryPrice > 0) { lo = Math.min(lo, m.entryPrice); hi = Math.max(hi, m.entryPrice); }
  if (m.stopPrice && m.stopPrice > 0) { lo = Math.min(lo, m.stopPrice); hi = Math.max(hi, m.stopPrice); }
  if (m.targetPrice && m.targetPrice > 0) { lo = Math.min(lo, m.targetPrice); hi = Math.max(hi, m.targetPrice); }

  const rg = snap.chart.range && snap.chart.range.state === "RANGE" && snap.chart.range.top != null && snap.chart.range.bottom != null && snap.chart.range.top > snap.chart.range.bottom ? snap.chart.range : null;
  const rgT = rg ? rg.top : null;
  const rgB = rg ? rg.bottom : null;
  if (rgT !== null && rgB !== null) { lo = Math.min(lo, rgB); hi = Math.max(hi, rgT); }

  const span = Math.max(hi - lo, hi * 0.0004, 1e-6);
  lo -= span * 0.10;
  hi += span * 0.10;
  const yOf = (p: number) => plotY + ((hi - p) / (hi - lo)) * priceH;

  // Y-axis price labels
  ctx.fillStyle = "rgba(150, 168, 204, 0.72)";
  ctx.font = "500 10.5px 'JetBrains Mono', monospace";
  for (let i = 0; i <= 4; i += 1) {
    const p = hi - ((hi - lo) * i) / 4;
    const gy = plotY + (priceH * i) / 4;
    ctx.fillText(fmtPrice(p, dec), plotX + plotW + 8, gy + 3.5);
  }

  // Candles & Volume
  const slotW = plotW / Math.max(1, candles.length);
  const bodyW = Math.max(3, Math.min(12, slotW * 0.62));
  const candlePoints: Array<{ x: number; y: number }> = [];

  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const cx = plotX + (i + 0.5) * slotW;
    const up = c.c >= c.o;
    const col = up ? "#34f5a5" : "#f45b78";
    const yo = yOf(c.o);
    const yc = yOf(c.c);
    const yh = yOf(c.h);
    const yl = yOf(c.l);
    candlePoints.push({ x: cx, y: yc });

    // Volume bar
    const vh = Math.max(2, (c.v / maxVol) * volH);
    ctx.fillStyle = up ? "rgba(52, 245, 165, 0.22)" : "rgba(244, 91, 120, 0.22)";
    ctx.fillRect(cx - bodyW / 2, plotY + plotH - vh, bodyW, vh);

    // Wick
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(cx, yh);
    ctx.lineTo(cx, yl);
    ctx.stroke();

    // Body
    const top = Math.min(yo, yc);
    const bh = Math.max(1.8, Math.abs(yc - yo));
    ctx.fillStyle = col;
    ctx.fillRect(cx - bodyW / 2, top, bodyW, bh);
  }

  // Detected range: top / middle / bottom lines + band + edge zones (20 %)
  if (rgT !== null && rgB !== null) {
    const rgTop: number = rgT;
    const rgBot: number = rgB;
    let x0 = plotX;
    if (rg && rg.rangeStart) {
      const idx = candles.findIndex((c) => c.t >= rg.rangeStart!);
      if (idx > 0) x0 = plotX + idx * slotW;
    }
    const yTop = yOf(rgTop);
    const yBot = yOf(rgBot);
    const yMid = yOf(rg?.mid ?? (rgTop + rgBot) / 2);
    const yBotZone = yOf(rgBot + 0.2 * (rgTop - rgBot));
    const yTopZone = yOf(rgTop - 0.2 * (rgTop - rgBot));
    ctx.save();
    ctx.fillStyle = "rgba(67, 240, 255, 0.07)";
    ctx.fillRect(x0, yTop, plotX + plotW - x0, yBot - yTop);
    ctx.fillStyle = "rgba(52, 245, 165, 0.10)";
    ctx.fillRect(x0, yBotZone, plotX + plotW - x0, yBot - yBotZone);
    ctx.fillStyle = "rgba(244, 91, 120, 0.10)";
    ctx.fillRect(x0, yTop, plotX + plotW - x0, yTopZone - yTop);
    const rline = (y: number, color: string, dash: number[], label: string, price: number) => {
      ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(plotX + plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.font = "700 10px 'JetBrains Mono', monospace";
      ctx.textAlign = "left";
      ctx.fillText(label + " " + fmtPrice(price, dec), x0 + 6, y - 4);
    };
    rline(yTop, "rgba(244, 91, 120, 0.95)", [], "HAUT RANGE", rgTop);
    rline(yMid, "rgba(255, 214, 102, 0.9)", [6, 4], "MILIEU", rg?.mid ?? (rgTop + rgBot) / 2);
    rline(yBot, "rgba(52, 245, 165, 0.95)", [], "BAS RANGE", rgBot);
    ctx.restore();
  } else if (snap.chart.range && snap.chart.range.state === "BREAKOUT") {
    ctx.save();
    ctx.fillStyle = "rgba(244, 91, 120, 0.9)";
    ctx.font = "700 11px 'JetBrains Mono', monospace";
    ctx.fillText("CASSURE · symbole bloqué jusqu'à un nouveau range", plotX + 8, plotY + 14);
    ctx.restore();
  }

  // EMA 9 & EMA 21
  const drawLine = (vals: number[], color: string, glow: string, lw: number) => {
    if (!vals || vals.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.shadowColor = glow;
    ctx.shadowBlur = 7;
    ctx.beginPath();
    for (let i = 0; i < vals.length; i += 1) {
      const x = plotX + (i + 0.5) * slotW;
      const y = yOf(vals[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  };
  drawLine(snap.chart.emaSlow, "#fb9f59", "rgba(251, 159, 89, 0.4)", 1.7);
  drawLine(snap.chart.emaFast, "#b88cff", "rgba(184, 140, 255, 0.55)", 2.0);

  // Entry / TP / SL horizontal lines
  let entryY: number | null = null;
  let entryX: number | null = null;
  let stopY: number | null = null;

  const drawLevel = (price: number | null, color: string, label: string): number | null => {
    if (!price || !(price > 0)) return null;
    const ly = Math.max(plotY + 6, Math.min(plotY + priceH - 6, yOf(price)));
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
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

  if (m.entryPrice) {
    entryY = drawLevel(m.entryPrice, "#8ab8ff", `ENTRÉE ${m.direction ?? ""} ${fmtPrice(m.entryPrice, dec)}`);
    entryX = plotX + plotW * 0.5;
  }
  if (m.targetPrice) {
    drawLevel(m.targetPrice, "#34f5a5", `TP${snap.position && snap.position.symbol === snap.chart.symbol && snap.position.strategy === "range" ? " MILIEU" : ""} · ${fmtPrice(m.targetPrice, dec)}`);
  }
  if (m.stopPrice) {
    stopY = drawLevel(m.stopPrice, "#f45b78", `SL · ${fmtPrice(m.stopPrice, dec)}`);
  }

  // Live price pulse dot & tag on right axis
  const lastPt = candlePoints[candlePoints.length - 1];
  const liveMid = snap.chart.mid || candles[candles.length - 1].c;
  const liveY = yOf(liveMid);
  const pulse = 0.5 + 0.5 * Math.sin(now / 260);
  const liveCol = snap.chart.trend === "up" ? "#34f5a5" : "#f45b78";

  ctx.save();
  ctx.fillStyle = liveCol;
  ctx.beginPath();
  ctx.arc(lastPt.x, liveY, 3.5 + pulse * 2.2, 0, Math.PI * 2);
  ctx.globalAlpha = 0.35;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.beginPath();
  ctx.arc(lastPt.x, liveY, 3.2, 0, Math.PI * 2);
  ctx.fill();

  // Right price tag
  ctx.fillStyle = liveCol;
  ctx.beginPath();
  ctx.roundRect(plotX + plotW + 3, liveY - 9, padR - 6, 18, 4);
  ctx.fill();
  ctx.fillStyle = "#0a0e18";
  ctx.font = "700 10.5px 'JetBrains Mono', monospace";
  ctx.fillText(fmtPrice(liveMid, dec), plotX + plotW + 7, liveY + 3.5);
  ctx.restore();

  return {
    plotX, plotY, plotW, plotH,
    lastX: lastPt.x, lastY: liveY,
    midX: plotX + plotW * 0.5, midY: plotY + priceH * 0.5,
    stopY, entryX, entryY, candlePoints,
  };
}

export function drawEquityChart(
  canvas: HTMLCanvasElement,
  snap: ScalperSnapshot,
  now: number,
): EquityGeometry {
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const w = Math.max(160, canvas.clientWidth || 320);
  const h = Math.max(70, canvas.clientHeight || 110);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const flows = [...(snap.flows || [])].reverse();
  const pts = flows.map((f) => f.equity).filter((v) => Number.isFinite(v) && v > 0);
  if (pts.length === 0) pts.push(snap.wallet.startEquity);
  pts.push(snap.wallet.equity);
  if (pts.length === 1) pts.unshift(snap.wallet.startEquity);

  const minV = Math.min(...pts, snap.wallet.startEquity) - 0.5;
  const maxV = Math.max(...pts, snap.wallet.startEquity) + 0.5;
  const pad = 10;
  const pw = w - pad * 2;
  const ph = h - pad * 2;
  const xOf = (i: number) => pad + (i / Math.max(1, pts.length - 1)) * pw;
  const yOf = (v: number) => pad + ((maxV - v) / Math.max(0.01, maxV - minV)) * ph;

  // Baseline $100
  const baseY = yOf(snap.wallet.startEquity);
  ctx.strokeStyle = "rgba(138, 184, 255, 0.22)";
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.moveTo(pad, baseY);
  ctx.lineTo(w - pad, baseY);
  ctx.stroke();
  ctx.setLineDash([]);

  const positive = snap.wallet.netPnl >= 0;
  const stroke = positive ? "#34f5a5" : "#f45b78";
  const grad = ctx.createLinearGradient(0, pad, 0, h - pad);
  grad.addColorStop(0, positive ? "rgba(52, 245, 165, 0.28)" : "rgba(244, 91, 120, 0.28)");
  grad.addColorStop(1, "rgba(15, 17, 26, 0)");

  ctx.beginPath();
  pts.forEach((v, i) => {
    const x = xOf(i);
    const y = yOf(v);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2.2;
  ctx.stroke();

  ctx.lineTo(xOf(pts.length - 1), h - pad);
  ctx.lineTo(xOf(0), h - pad);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  const tipX = xOf(pts.length - 1);
  const tipY = yOf(pts[pts.length - 1]);
  const r = 3.2 + Math.sin(now / 300) * 1.1;
  ctx.fillStyle = stroke;
  ctx.beginPath();
  ctx.arc(tipX, tipY, r, 0, Math.PI * 2);
  ctx.fill();

  return { tipX, tipY };
}
