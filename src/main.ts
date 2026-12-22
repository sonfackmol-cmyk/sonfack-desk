import "./styles.css";
import { AgentStage } from "./agents.ts";
import { drawChart } from "./chart.ts";
import type { DeskSnapshot } from "./types.ts";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("missing #app");

app.innerHTML = `
  <header class="topbar">
    <div class="brand">
      <h1>Sonfack Desk</h1>
      <p>Advanced</p>
    </div>
    <div class="top-actions">
      <span class="live-dot"><i></i> LIVE 24/7</span>
      <button class="btn" id="checkBtn">CHECK</button>
      <button class="btn" id="pauseBtn">Pause</button>
      <button class="btn" id="notifyBtn">Notifications</button>
      <button class="btn cyan" id="installBtn">Install App</button>
    </div>
  </header>
  <div class="navstrip">
    <div class="clock mono" id="uptime">00:00:00</div>
    <div class="feed" id="feedStatus">Connecting to live Solana feeds</div>
    <div class="tags" id="tags"></div>
  </div>
  <main class="grid">
    <section class="card wallet">
      <h2>Wallet Status</h2>
      <div class="stat-grid">
        <div class="stat wide"><label>Wallet equity</label><strong id="equity">$100.00</strong></div>
        <div class="stat"><label>Net P&amp;L</label><strong id="pnl">$0.00</strong></div>
        <div class="stat"><label>ROI</label><strong id="roi">0.00%</strong></div>
        <div class="stat"><label>Multiple</label><strong id="mult">1.00x</strong></div>
      </div>
    </section>
    <section class="card chart-panel" id="chartPanel">
      <div class="chart-head">
        <div>
          <div class="sym" id="chartSym">SOLANA LIVE</div>
          <div class="mono" id="chartPx">Awaiting real pair</div>
        </div>
        <div class="mono" id="chartSrc">real feed</div>
      </div>
      <div class="chart-wrap" id="chartWrap">
        <canvas id="chart"></canvas>
        <canvas id="fx"></canvas>
        <div class="preflight" id="preflight" hidden>
          <h3><span class="ring" id="ring"></span> PREFLIGHT HUD</h3>
          <div id="preflightChecks"></div>
        </div>
      </div>
      <div class="desk" id="desk"></div>
      <div class="stage" id="stage"></div>
    </section>
    <section class="card session">
      <h2>Session Status</h2>
      <div class="stat-grid">
        <div class="stat"><label>24/7 uptime</label><strong id="sessionUp">00:00:00</strong></div>
        <div class="stat"><label>Scanned pairs</label><strong id="scanned">0</strong></div>
        <div class="stat wide"><label>RISK vetoes</label><strong id="vetoes">0</strong></div>
      </div>
      <div class="check-list" id="checklist"></div>
    </section>
    <section class="card terminal">
      <h2>Sonfack Desk Terminal</h2>
      <div class="tabs" id="tabs">
        <button class="tab active" data-tab="positions">Positions</button>
        <button class="tab" data-tab="risk">Risk limits</button>
        <button class="tab" data-tab="history">Trade history</button>
        <button class="tab" data-tab="flow">Wallet flow</button>
      </div>
      <div class="panel-body" id="tabBody"></div>
      <div class="panel-body log" style="margin-top:8px;">
        <table>
          <thead><tr><th>Time</th><th>Agent</th><th>Action</th></tr></thead>
          <tbody id="logBody"></tbody>
        </table>
      </div>
    </section>
    <section class="card book">
      <h2>Market Trades &amp; Order Book</h2>
      <div class="book-meta"><span id="bookLiq">Liquidity —</span><span id="bookVol">Vol 24h —</span></div>
      <div class="panel-body" id="bookBody"></div>
    </section>
  </main>
`;

const stage = new AgentStage(document.querySelector("#stage")!);
const chartCanvas = document.querySelector<HTMLCanvasElement>("#chart")!;
const fxCanvas = document.querySelector<HTMLCanvasElement>("#fx")!;
let snap: DeskSnapshot | null = null;
let tab = "positions";
let lastEquity = 100;
let lastEventTs = Date.now() - 5000;
let notifyOn = false;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let ws: WebSocket | null = null;

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

function money(n: number): string {
  const sign = n < 0 ? "-" : "";
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}

function fmtPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  if (price >= 1) return price.toFixed(4);
  if (price >= 0.01) return price.toFixed(6);
  return price.toFixed(8);
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-GB", { hour12: false });
}

function uptime(startedAt: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const h = String(Math.floor(sec / 3600)).padStart(2, "0");
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function statusClass(status: string): string {
  return status;
}

function render(next: DeskSnapshot): void {
  snap = next;
  const equityEl = document.querySelector("#equity")!;
  equityEl.textContent = money(next.wallet.equity);
  if (Math.abs(next.wallet.equity - lastEquity) > 0.001) {
    equityEl.classList.remove("flash");
    void (equityEl as HTMLElement).offsetWidth;
    equityEl.classList.add("flash");
    lastEquity = next.wallet.equity;
  }
  const pnlEl = document.querySelector("#pnl")!;
  pnlEl.textContent = `${next.wallet.netPnl >= 0 ? "+" : ""}${money(next.wallet.netPnl)}`;
  pnlEl.className = next.wallet.netPnl >= 0 ? "up" : "down";
  const roiEl = document.querySelector("#roi")!;
  roiEl.textContent = `${next.wallet.roi >= 0 ? "+" : ""}${next.wallet.roi.toFixed(2)}%`;
  roiEl.className = next.wallet.roi >= 0 ? "up" : "down";
  document.querySelector("#mult")!.textContent = `${next.wallet.multiple.toFixed(2)}x`;
  document.querySelector("#scanned")!.textContent = String(next.session.scanned);
  document.querySelector("#vetoes")!.textContent = String(next.session.vetoes);
  document.querySelector("#pauseBtn")!.textContent = next.paused ? "Resume" : "Pause";

  const feed = document.querySelector("#feedStatus")!;
  feed.textContent = next.feed.status;
  feed.className = next.feed.rateLimited ? "feed bad" : "feed";

  document.querySelector("#tags")!.innerHTML = next.tags
    .map((tag) => `<span class="tag ${tag.kind}">${tag.label}</span>`)
    .join("");

  const checks = [
    ["Authority check", next.checklist.authority],
    ["Liquidity >= 15x", next.checklist.liquidity],
    ["Top 10 < 18%", next.checklist.top10],
    [next.checklist.monitor, next.position ? "pass" : "run"],
  ];
  document.querySelector("#checklist")!.innerHTML = checks
    .map(([label, status]) => `<div class="check"><span>${label}</span><span class="${statusClass(String(status))}">${status}</span></div>`)
    .join("");

  if (next.active) {
    document.querySelector("#chartSym")!.textContent = `${next.active.symbol}/SOL`;
    const chg = next.active.changePct;
    document.querySelector("#chartPx")!.innerHTML = `${fmtPrice(next.active.price)} <span class="${chg >= 0 ? "up" : "down"}">${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%</span>`;
    document.querySelector("#chartSrc")!.textContent = `${next.active.source} · live`;
    stage.setTicker(next.active.symbol, next.active.color);
  } else {
    document.querySelector("#chartSym")!.textContent = "SOLANA LIVE";
    document.querySelector("#chartPx")!.textContent = next.feed.status;
    document.querySelector("#chartSrc")!.textContent = next.marketSource;
  }

  const hud = document.querySelector<HTMLElement>("#preflight")!;
  hud.hidden = !next.preflight.visible;
  hud.classList.toggle("fail", next.preflight.failed || next.scene.hudFlash);
  document.querySelector<HTMLElement>("#ring")!.style.display = next.preflight.spinning ? "inline-block" : "none";
  document.querySelector("#preflightChecks")!.innerHTML = next.preflight.checks
    .map((check) => `<div class="check"><span>${check.label}</span><span class="${check.status}">${check.status}</span></div>`)
    .join("");

  renderTab(next);
  document.querySelector("#logBody")!.innerHTML = next.logs
    .slice()
    .reverse()
    .map((line) => `<tr><td>${fmtTime(line.ts)}</td><td>${line.agent}</td><td>${line.action}</td></tr>`)
    .join("");

  document.querySelector("#bookLiq")!.textContent = `Liquidity $${Math.round(next.orderbook.liquidityUsd).toLocaleString()}`;
  document.querySelector("#bookVol")!.textContent = next.active ? `Vol 24h $${Math.round(next.active.volumeH24).toLocaleString()}` : "Vol 24h —";
  renderBook(next);
  maybeNotify(next);
}

function renderTab(next: DeskSnapshot): void {
  const body = document.querySelector("#tabBody")!;
  if (tab === "risk") {
    body.innerHTML = `<div class="rules">${next.rules.map((rule) => `<div class="rule">${rule}</div>`).join("")}</div>`;
    return;
  }
  if (tab === "positions") {
    if (next.positions.length === 0) {
      body.innerHTML = `<div class="book-empty">No open paper position. Scanning live Solana pairs.</div>`;
      return;
    }
    body.innerHTML = `<table><thead><tr><th>Pair</th><th>Entry</th><th>Mark</th><th>P&amp;L</th><th>Stop</th></tr></thead><tbody>${next.positions
      .map(
        (p) =>
          `<tr><td>${p.symbol}</td><td>${fmtPrice(p.entryPrice)}</td><td>${fmtPrice(p.price)}</td><td class="${p.pnlUsd >= 0 ? "up" : "down"}">${p.pnlPct.toFixed(2)}%</td><td>${fmtPrice(p.trailPrice ?? p.stopPrice)}</td></tr>`,
      )
      .join("")}</tbody></table>`;
    return;
  }
  if (tab === "history") {
    body.innerHTML = `<table><thead><tr><th>Time</th><th>Side</th><th>Pair</th><th>Px</th><th>USD</th></tr></thead><tbody>${next.trades
      .map((t) => `<tr><td>${fmtTime(t.ts)}</td><td>${t.side}</td><td>${t.symbol}</td><td>${fmtPrice(t.price)}</td><td>${t.sizeUsd.toFixed(2)}</td></tr>`)
      .join("")}</tbody></table>`;
    return;
  }
  body.innerHTML = `<table><thead><tr><th>Time</th><th>Kind</th><th>Amount</th><th>Equity</th></tr></thead><tbody>${next.flows
    .map((f) => `<tr><td>${fmtTime(f.ts)}</td><td>${f.kind}</td><td>${f.amountUsd.toFixed(2)}</td><td>${f.equity.toFixed(2)}</td></tr>`)
    .join("")}</tbody></table>`;
}

function renderBook(next: DeskSnapshot): void {
  const body = document.querySelector("#bookBody")!;
  if (next.orderbook.asks.length === 0 && next.orderbook.bids.length === 0) {
    body.innerHTML = `<div class="book-empty">${next.feed.rateLimited ? "Rate limited — retrying real feed" : "Waiting for real pool trades"}</div>`;
    return;
  }
  const row = (lvl: { price: number; size: number; depth: number }, side: "ask" | "bid") =>
    `<div class="lvl ${side}"><i class="bar" style="width:${Math.max(8, lvl.depth * 100)}%"></i><span>${fmtPrice(lvl.price)}</span><span>${lvl.size.toFixed(2)}</span><span>${(lvl.depth * 100).toFixed(0)}%</span></div>`;
  body.innerHTML = `
    <div class="lvl"><span>Price</span><span>Size</span><span>Depth</span></div>
    ${next.orderbook.asks.map((lvl) => row(lvl, "ask")).join("")}
    <div class="book-empty">Live pool trades</div>
    ${next.orderbook.bids.map((lvl) => row(lvl, "bid")).join("")}
  `;
}

function maybeNotify(next: DeskSnapshot): void {
  if (!notifyOn || !("Notification" in window) || Notification.permission !== "granted") return;
  const fresh = next.tags.filter((tag) => tag.ts > lastEventTs && (tag.kind === "blocked" || tag.kind === "entry" || tag.kind === "sold" || tag.kind === "stopped"));
  for (const tag of fresh) {
    new Notification("Sonfack Desk", { body: tag.label, icon: "/icons/icon-192.png" });
  }
  if (fresh.length) lastEventTs = Date.now();
}

function connect(): void {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as { type: string; payload: DeskSnapshot };
      if (msg.type === "state") render(msg.payload);
    } catch {
      // ignore malformed frames
    }
  };
  ws.onclose = () => {
    window.setTimeout(connect, 1200);
  };
}

function send(payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

document.querySelector("#tabs")!.addEventListener("click", (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>(".tab");
  if (!btn?.dataset.tab) return;
  tab = btn.dataset.tab;
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("active", el === btn));
  if (snap) renderTab(snap);
});

document.querySelector("#pauseBtn")!.addEventListener("click", () => {
  if (!snap) return;
  send({ type: "pause", paused: !snap.paused });
});
document.querySelector("#checkBtn")!.addEventListener("click", () => send({ type: "check" }));
document.querySelector("#notifyBtn")!.addEventListener("click", async () => {
  if (!("Notification" in window)) return;
  const perm = await Notification.requestPermission();
  notifyOn = perm === "granted";
  document.querySelector("#notifyBtn")!.textContent = notifyOn ? "Alerts on" : "Notifications";
});
document.querySelector("#installBtn")!.addEventListener("click", async () => {
  if (deferredPrompt) {
    await deferredPrompt.prompt();
    deferredPrompt = null;
    return;
  }
  document.querySelector("#installBtn")!.textContent = "Use browser Install";
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredPrompt = event as BeforeInstallPromptEvent;
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

function loop(now: number): void {
  if (snap) {
    document.querySelector("#uptime")!.textContent = uptime(snap.startedAt);
    document.querySelector("#sessionUp")!.textContent = uptime(snap.startedAt);
    drawChart(chartCanvas, fxCanvas, snap, now);
    const stageEl = document.querySelector("#stage")!.getBoundingClientRect();
    const chartEl = document.querySelector("#chartWrap")!.getBoundingClientRect();
    const deskEl = document.querySelector("#desk")!.getBoundingClientRect();
    stage.frame(snap, chartEl, deskEl, stageEl, now);
  }
  requestAnimationFrame(loop);
}

connect();
requestAnimationFrame(loop);

void fetch("/api/snapshot")
  .then((res) => res.json())
  .then((data: DeskSnapshot) => render(data))
  .catch(() => undefined);
