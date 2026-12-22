import type { DeskSnapshot } from "./types.ts";

function priceLabel(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  if (price >= 1) return price.toFixed(4);
  if (price >= 0.01) return price.toFixed(6);
  return price.toFixed(8);
}

export function drawChart(
  canvas: HTMLCanvasElement,
  fx: HTMLCanvasElement,
  snap: DeskSnapshot,
  now: number,
): void {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.floor(rect.width));
  const h = Math.max(1, Math.floor(rect.height));
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    fx.width = canvas.width;
    fx.height = canvas.height;
  }
  const ctx = canvas.getContext("2d");
  const fctx = fx.getContext("2d");
  if (!ctx || !fctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  fctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  fctx.clearRect(0, 0, w, h);

  ctx.fillStyle = "#10131c";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "rgba(255,255,255,0.04)";
  ctx.lineWidth = 1;
  for (let i = 1; i < 6; i += 1) {
    const y = (h / 6) * i;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  const prices = snap.chart.prices.filter((p) => p > 0);
  if (prices.length < 2) {
    ctx.fillStyle = "#8b93a7";
    ctx.font = "12px 'JetBrains Mono', monospace";
    ctx.fillText(snap.feed.status || "Waiting for real Solana pairs", 16, h / 2);
    return;
  }

  const markers = snap.chart.markers;
  const min = Math.min(...prices);
  const max = Math.max(...prices);
  const pad = (max - min) * 0.18 || max * 0.04 || 1e-9;
  let lo = min - pad;
  let hi = max + pad;
  const near = (price: number | null) => typeof price === "number" && price > 0 && price >= lo * 0.92 && price <= hi * 1.08;
  for (const marker of [markers.stopPrice, markers.trailPrice]) {
    if (near(marker) && marker != null) {
      lo = Math.min(lo, marker);
      hi = Math.max(hi, marker);
    }
  }
  const xAt = (i: number) => (i / (prices.length - 1)) * (w - 16) + 8;
  const yAt = (p: number) => h - 18 - ((p - lo) / (hi - lo)) * (h - 36);

  const up = snap.chart.trend === "up";
  const line = up ? "#00E5FF" : "#FF3B6B";
  const fillTop = up ? "rgba(0,229,255,0.38)" : "rgba(255,59,107,0.38)";

  ctx.beginPath();
  prices.forEach((p, i) => {
    const x = xAt(i);
    const y = yAt(p);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.lineTo(xAt(prices.length - 1), h - 8);
  ctx.lineTo(xAt(0), h - 8);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, fillTop);
  grad.addColorStop(1, "rgba(15,17,26,0)");
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  prices.forEach((p, i) => {
    const x = xAt(i);
    const y = yAt(p);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = line;
  ctx.lineWidth = 2.2;
  ctx.shadowColor = line;
  ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.shadowBlur = 0;

  const hline = (price: number, color: string, label: string, dash: number[] = []) => {
    const y = yAt(price);
    ctx.save();
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(8, y);
    ctx.lineTo(w - 8, y);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.font = "10px 'JetBrains Mono', monospace";
    ctx.fillText(`${label}  ${priceLabel(price)}`, 12, Math.max(12, y - 4));
    ctx.restore();
  };

  const drawMarker = (price: number | null, color: string, label: string, dash: number[] = []) => {
    if (!price) return;
    if (price < lo || price > hi) {
      ctx.fillStyle = color;
      ctx.font = "10px 'JetBrains Mono', monospace";
      ctx.fillText(`${label}  ${priceLabel(price)}`, 12, price > hi ? 16 : h - 10);
      return;
    }
    hline(price, color, label, dash);
  };
  drawMarker(markers.stopPrice, "#FF3B6B", "STOP -12%");
  drawMarker(markers.halfPrice, "#22C55E", "SELL 50% @ +100%");
  drawMarker(markers.trailPrice, "#A855F7", "TRAIL -18%", [5, 5]);

  if (markers.entryIndex != null && prices[markers.entryIndex] != null) {
    const x = xAt(Math.min(markers.entryIndex, prices.length - 1));
    const y = yAt(prices[Math.min(markers.entryIndex, prices.length - 1)]);
    ctx.fillStyle = "#F472B6";
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = "10px 'JetBrains Mono', monospace";
    ctx.fillText("ENTRY", x + 8, y - 8);
  }
  if (markers.soldIndex != null && prices[markers.soldIndex] != null) {
    const i = Math.min(markers.soldIndex, prices.length - 1);
    const x = xAt(i);
    const y = yAt(prices[i]);
    ctx.fillStyle = "#22C55E";
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillText("SOLD", x + 8, y - 8);
  }

  if (markers.stopWatch) {
    ctx.fillStyle = "rgba(34,197,94,0.16)";
    ctx.strokeStyle = "#22C55E";
    ctx.lineWidth = 1;
    roundRect(ctx, w - 118, 10, 106, 22, 11);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#22C55E";
    ctx.font = "10px 'JetBrains Mono', monospace";
    ctx.fillText("STOP WATCH", w - 108, 25);
  }

  drawEffects(fctx, w, h, snap, now, xAt, yAt, prices);
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawEffects(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  snap: DeskSnapshot,
  now: number,
  xAt: (i: number) => number,
  yAt: (p: number) => number,
  prices: number[],
): void {
  const flying = snap.scene.flights.filter((f) => f.mode === "fly");
  for (const flight of flying) {
    const x = flight.x * w;
    const y = flight.y * h;
    if (flight.effect === "radar") {
      ctx.strokeStyle = "rgba(56,189,248,0.7)";
      for (let i = 0; i < 3; i += 1) {
        const r = 16 + ((now / 18 + i * 18) % 54);
        ctx.beginPath();
        ctx.arc(x, y, r, -0.9, 0.9);
        ctx.stroke();
      }
    }
    if (flight.effect === "radio") {
      ctx.strokeStyle = "rgba(34,197,94,0.75)";
      for (let i = 1; i <= 3; i += 1) {
        ctx.beginPath();
        ctx.arc(x, y, 10 + i * 12 + ((now / 30) % 12), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    if (flight.effect === "crosshair" || flight.effect === "entry") {
      ctx.strokeStyle = "#F472B6";
      ctx.beginPath();
      ctx.arc(x, y, 16, 0, Math.PI * 2);
      ctx.moveTo(x - 22, y);
      ctx.lineTo(x + 22, y);
      ctx.moveTo(x, y - 22);
      ctx.lineTo(x, y + 22);
      ctx.stroke();
    }
    if (flight.effect === "cluster") {
      ctx.fillStyle = "rgba(56,189,248,0.8)";
      for (let i = 0; i < 6; i += 1) {
        const a = now / 400 + i;
        ctx.beginPath();
        ctx.arc(x + Math.cos(a) * 22, y + Math.sin(a) * 14, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  if (snap.scene.vetoStamp) {
    ctx.save();
    ctx.translate(w * 0.5, h * 0.42);
    ctx.rotate(-0.18);
    ctx.strokeStyle = "#FF3B6B";
    ctx.fillStyle = "rgba(255,59,107,0.12)";
    ctx.lineWidth = 4;
    ctx.strokeRect(-78, -28, 156, 56);
    ctx.fillRect(-78, -28, 156, 56);
    ctx.fillStyle = "#FF3B6B";
    ctx.font = "700 28px Inter, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("VETO  X", 0, 10);
    ctx.restore();
  }

  if (snap.scene.particles) {
    for (let i = 0; i < 28; i += 1) {
      const a = (i / 28) * Math.PI * 2 + now / 300;
      const r = 20 + ((now / 8 + i * 9) % 70);
      ctx.fillStyle = i % 2 ? "#00E5FF" : "#22C55E";
      ctx.beginPath();
      ctx.arc(w * 0.62 + Math.cos(a) * r, h * 0.4 + Math.sin(a) * r, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (prices.length > 1) {
    const last = prices[prices.length - 1];
    ctx.fillStyle = snap.chart.trend === "up" ? "#00E5FF" : "#FF3B6B";
    ctx.beginPath();
    ctx.arc(xAt(prices.length - 1), yAt(last), 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}
