import "./styles.css";
import { AgentChoreographer, AGENT_COLOR, DESK_AGENTS, type StageAnchors } from "./agents.ts";
import { drawEquityChart, drawMainChart, fmtPrice } from "./chart.ts";
import type { CheckStatus, DeskSnapshot } from "./types.ts";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("Missing #app");

app.innerHTML = `
  <div class="desk-root" id="deskRoot">
    <!-- Floating Alert Toast (slides in on real veto / entry / exit events) -->
    <div class="alert-toast" id="alertToast">
      <div class="toast-icon"><div class="bot-avatar"><i></i><i></i></div></div>
      <div class="toast-body">
        <div class="toast-top">
          <span>Sonfack Desk</span>
          <span class="mono" id="toastTime">00:00</span>
        </div>
        <div class="toast-headline" id="toastHeadline">Sonfack Desk · Live</div>
        <div class="toast-sub" id="toastSub">10 agents online · Real Solana DEX feed</div>
      </div>
    </div>

    <!-- ROW 1: TOP HEADER BAR -->
    <header class="topbar">
      <div class="brand-wrap">
        <div class="bot-avatar"><i></i><i></i></div>
        <span class="brand-title">Sonfack Desk</span>
        <span class="brand-sub">Advanced</span>
        <nav class="top-nav">
          <button class="nav-item" id="navMarkets" type="button">Markets</button>
          <button class="nav-item active" id="navTrade" type="button">Trade</button>
          <button class="nav-item" id="navCopy" type="button">Copy</button>
        </nav>
      </div>
      <div class="top-right">
        <div class="agents-pill"><span class="dot"></span><span id="agentsStatusText">10 agents · auto</span></div>
        <button class="ctrl-btn" id="checkBtn" type="button" title="Force live scan">CHECK</button>
        <button class="ctrl-btn" id="pauseBtn" type="button" title="Pause / Resume">PAUSE</button>
        <button class="ctrl-btn" id="installBtn" type="button" style="display:none;">APP</button>
        <div class="top-clock" id="topClock">--:--</div>
      </div>
    </header>

    <!-- ROW 2: TOKEN PAIR STRIP -->
    <section class="pair-strip" id="pairStrip"></section>

    <!-- ROW 3: PORTFOLIO + SESSION -->
    <section class="top-metrics">
      <div class="panel portfolio-card">
        <div class="card-head">
          <div class="card-head-left">
            <span class="card-title">Portfolio</span>
            <span class="session-range" id="sessionRange">00:00 – LIVE</span>
            <div class="port-status-track">
              <span class="port-badge" id="portBadge">CHECK</span>
              <div class="port-dots" id="portDots">
                <span class="on"></span><span class="on"></span><span></span><span></span>
              </div>
              <span class="port-sym-pill" id="portSym">$SOL</span>
            </div>
          </div>
          <span class="start-equity" id="startEquity">Start $100.00</span>
        </div>
        <div class="portfolio-body">
          <div class="wallet-col">
            <div>
              <div class="wallet-label">Wallet equity</div>
              <div class="wallet-equity" id="walletEquity">$100.00</div>
              <div class="wallet-pnl-row">
                <span>Net P&amp;L</span>
                <strong id="walletPnl">+$0.00</strong>
              </div>
            </div>
            <div class="wallet-subgrid">
              <div>
                <label>ROI</label>
                <strong id="walletRoi">+0.00%</strong>
              </div>
              <div>
                <label>Multiple</label>
                <strong class="white" id="walletMult">1.00×</strong>
              </div>
            </div>
          </div>
          <div class="equity-chart-wrap" id="equityWrap">
            <canvas id="equityCanvas"></canvas>
          </div>
        </div>
      </div>

      <div class="panel session-card" id="sessionCard">
        <div class="card-head" style="margin-bottom:4px;">
          <span class="card-title">Session</span>
          <span class="session-up" id="sessionUp">0h 00m</span>
        </div>
        <div class="session-counts">
          <span>Scanned <strong id="scannedCount">0</strong></span>
          <span>RISK vetoes <strong class="red" id="vetoCount">0</strong></span>
        </div>
        <div class="session-pair-row">
          <span class="session-pair-name" id="sessionPair">SOLANA/SOL</span>
          <span class="session-pill" id="sessionPill">BUY · CHECK</span>
        </div>
        <div class="session-kv" id="sessionKv">
          <div class="session-kv-row"><span>RUG security</span><strong class="run">Checking</strong></div>
          <div class="session-kv-row"><span>SMC Sweep/MSS</span><strong class="run">Checking</strong></div>
          <div class="session-kv-row"><span>RISK 0.5% / -2%</span><strong class="run">Pending</strong></div>
        </div>
        <div>
          <div class="session-bar-track"><div class="session-bar-fill" id="sessionBar"></div></div>
          <div class="session-foot">
            <span class="agent-tag" id="sessionAgentTag">SCOUT</span>
            <span id="sessionStep">2 / 4</span>
          </div>
        </div>
      </div>
    </section>

    <!-- ROW 4: MAIN CANDLESTICK CHART PANEL -->
    <section class="panel chart-panel">
      <div class="chart-head">
        <div class="chart-head-left">
          <div class="chart-sym-badge" id="chartBadge">S</div>
          <span class="chart-sym" id="chartSym">SOLANA/SOL</span>
          <span class="chart-price" id="chartPrice">—</span>
          <span class="live-ticks-pill" id="liveTicksPill"><i></i><span id="liveTicksTxt">Live ticks</span></span>
        </div>
        <div class="chart-legend">
          <span class="leg-ma5">— MA 5</span>
          <span class="leg-ma13">— MA 13</span>
          <span class="leg-vol">▮▮ VOL</span>
        </div>
      </div>
      <div class="chart-body" id="chartBody">
        <canvas id="mainChart"></canvas>

        <!-- Glassmorphic Preflight HUD Box (matches video frames b_008-b_013 & frame 15) -->
        <div class="preflight-hud" id="preflightHud">
          <div class="pf-left">
            <div class="pf-kicker"><i></i><span id="pfKicker">PAIR / PREFLIGHT</span></div>
            <div>
              <div class="pf-title" id="pfTitle">Permissions</div>
              <div class="pf-sub" id="pfSub">Authority &amp; liquidity check</div>
            </div>
            <div class="pf-pill" id="pfPill">Risk review</div>
          </div>
          <div class="pf-viz">
            <svg viewBox="0 0 100 100" fill="none">
              <circle cx="50" cy="50" r="40" stroke="rgba(138,184,255,0.28)" stroke-width="1" stroke-dasharray="3 3"/>
              <polygon points="50,14 81,32 81,68 50,86 19,68 19,32" stroke="#8ab8ff" stroke-width="1.5" fill="rgba(138,184,255,0.06)"/>
              <line x1="50" y1="14" x2="50" y2="86" stroke="#b8d5ff" stroke-width="1.3"/>
              <line x1="19" y1="32" x2="81" y2="68" stroke="#b8d5ff" stroke-width="1.3"/>
              <line x1="81" y1="32" x2="19" y2="68" stroke="#b8d5ff" stroke-width="1.3"/>
              <circle cx="50" cy="50" r="5" fill="#43e8ff"/>
              <circle cx="50" cy="14" r="3" fill="#eef4ff"/>
              <circle cx="81" cy="32" r="3" fill="#eef4ff"/>
              <circle cx="81" cy="68" r="3" fill="#eef4ff"/>
              <circle cx="50" cy="86" r="3" fill="#eef4ff"/>
              <circle cx="19" cy="68" r="3" fill="#eef4ff"/>
              <circle cx="19" cy="32" r="3" fill="#eef4ff"/>
            </svg>
          </div>
        </div>

        <!-- Position HUD Overlay (shown when in an active real trade) -->
        <div class="position-hud hidden" id="positionHud">
          <div class="pos-chip pnl" id="posPnlChip">P&amp;L +$0.00</div>
          <div class="pos-chip entry" id="posEntryChip">ENTRY 0.000000</div>
          <div class="pos-chip half" id="posHalfChip">TP1 · SELL 50%</div>
          <div class="pos-chip trail" id="posTrailChip">STRUCTURAL SL / TRAIL</div>
        </div>
      </div>
    </section>

    <!-- ROW 5: AGENT DESK STRIP -->
    <section class="panel agent-desk" id="agentDesk">
      <div class="desk-head">
        <div class="desk-pipeline">
          <span class="desk-tok" id="deskTok">AGENT DESK</span>
          <div class="pipe-stages" id="pipeStages">
            <span class="pipe-step active" data-stage="SCOUT">SCOUT</span>
            <span class="pipe-step" data-stage="RUG">RUG</span>
            <span class="pipe-step" data-stage="WHALE">WHALE</span>
            <span class="pipe-step" data-stage="RISK">RISK</span>
            <span class="pipe-step" data-stage="SNIPER">SNIPER</span>
            <span class="pipe-step" data-stage="WAIT">WAIT</span>
          </div>
        </div>
        <div class="desk-ticker" id="deskTicker">SCOUT / Scanning live Solana pairs</div>
      </div>
      <div class="agent-slots" id="agentSlots"></div>
    </section>

    <!-- ROW 6: 3-COLUMN BOTTOM DATA ROW -->
    <section class="bottom-row">
      <div class="panel data-card">
        <div class="data-head">
          <h3>Sonfack Desk / Log</h3>
          <span class="meta">10 online</span>
        </div>
        <div class="log-list" id="logList"></div>
      </div>

      <div class="panel data-card">
        <div class="data-head">
          <h3>Market Trades</h3>
          <span class="meta muted" id="tradesMeta">Live</span>
        </div>
        <div class="tbl-head"><span>Price</span><span>Size</span><span>Time</span></div>
        <div class="trades-list" id="tradesList"></div>
      </div>

      <div class="panel data-card">
        <div class="data-head">
          <h3>Order Book</h3>
          <span class="meta muted" id="obMeta" title="Solana AMM pools have no order book. Depth is derived from the pool's real reserves with constant-product math (x·y=k): USD size that moves price by ±0.25%, ±0.5%, ±1%, ±2%.">AMM depth</span>
        </div>
        <div class="ob-head"><span>Price</span><span>Size</span><span>Total</span></div>
        <div class="ob-rows" id="obAsks"></div>
        <div class="ob-mid">
          <strong id="obMidPrice">—</strong>
          <span>Mid</span>
        </div>
        <div class="ob-rows" id="obBids"></div>
      </div>
    </section>

    <!-- ROW 7: FOOTER TABS + SUMMARY STRIP -->
    <section class="panel footer-panel">
      <div class="footer-tabs-row">
        <div class="footer-tabs" id="footerTabs">
          <button class="ftab active" data-tab="positions" type="button">Positions</button>
          <button class="ftab" data-tab="risk" type="button">Risk limits</button>
          <button class="ftab" data-tab="history" type="button">Trade history</button>
          <button class="ftab" data-tab="flow" type="button">Wallet flow</button>
        </div>
        <div class="risk-enabled"><i></i> RISK · Veto enabled</div>
      </div>
      <div class="footer-strip" id="footerStrip"></div>
    </section>

    <!-- FULL-DASHBOARD 60FPS AGENT OVERLAY CANVAS -->
    <canvas id="agentCanvas" width="1080" height="1350"></canvas>
  </div>
`;

// Build the 10 Agent Desk slots
const slotsEl = document.querySelector<HTMLDivElement>("#agentSlots")!;
slotsEl.innerHTML = DESK_AGENTS.map(
  (a) => `<div class="agent-slot" data-slot="${a.id}" style="--c:${a.color}"><span class="slot-label">${a.id}</span></div>`,
).join("");

const deskRoot = document.querySelector<HTMLDivElement>("#deskRoot")!;
const mainChartCanvas = document.querySelector<HTMLCanvasElement>("#mainChart")!;
const equityCanvas = document.querySelector<HTMLCanvasElement>("#equityCanvas")!;
const agentCanvas = document.querySelector<HTMLCanvasElement>("#agentCanvas")!;
const choreographer = new AgentChoreographer();

let snap: DeskSnapshot | null = null;
let activeTab: "positions" | "risk" | "history" | "flow" = "positions";
let ws: WebSocket | null = null;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let lastTradeTx = "";
let toastTimer: number | null = null;
let lastToastKey = "";

// Responsive layout:
// - Phones (portrait): fixed 1080x1350 reference frame scaled to fit (unchanged).
// - Wide / landscape screens: fluid desktop grid that fills the whole window.
const wideQuery = window.matchMedia("(orientation: landscape) and (min-width: 960px) and (min-height: 500px)");
function isWideLayout(): boolean {
  return wideQuery.matches;
}
function fitViewport(): void {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (isWideLayout()) {
    document.documentElement.classList.add("layout-wide");
    deskRoot.style.transform = "none";
    return;
  }
  document.documentElement.classList.remove("layout-wide");
  const pad = vw < 640 ? 4 : 16;
  const scale = Math.min((vw - pad) / 1080, (vh - pad) / 1350);
  deskRoot.style.transform = `scale(${Math.max(0.25, scale).toFixed(4)})`;
}
fitViewport();
window.addEventListener("resize", fitViewport);
window.addEventListener("orientationchange", fitViewport);
wideQuery.addEventListener("change", fitViewport);

function fmtMoney(n: number, signed = false): string {
  if (!Number.isFinite(n)) return "$0.00";
  const abs = Math.abs(n).toFixed(2);
  if (n < 0) return `-$${abs}`;
  return signed ? `+$${abs}` : `$${abs}`;
}

function fmtHM(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function fmtClock(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });
}

function fmtUptime(startedAt: number): string {
  const mins = Math.max(0, Math.floor((Date.now() - startedAt) / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function statusText(s: CheckStatus): { text: string; cls: string } {
  if (s === "pass") return { text: "Passed", cls: "pass" };
  if (s === "fail") return { text: "Blocked", cls: "fail" };
  if (s === "run") return { text: "Checking", cls: "run" };
  return { text: "Pending", cls: "" };
}

function showToast(headlineHtml: string, sub: string, key: string): void {
  if (key === lastToastKey) return;
  lastToastKey = key;
  const el = document.querySelector<HTMLDivElement>("#alertToast")!;
  document.querySelector("#toastTime")!.textContent = fmtClock(Date.now());
  document.querySelector("#toastHeadline")!.innerHTML = headlineHtml;
  document.querySelector("#toastSub")!.textContent = sub;
  el.classList.add("show");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.remove("show");
  }, 3600);
}

function sparkSvg(seed: string, color: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) % 997;
  const pts: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const x = Math.round((i / 7) * 32) + 1;
    const y = Math.round(4 + ((Math.sin(h + i * 1.35) * 0.5 + 0.5) * 14));
    pts.push(`${x},${y}`);
  }
  return `<svg class="pair-spark" viewBox="0 0 34 22" fill="none"><polyline points="${pts.join(" ")}" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function renderPairs(s: DeskSnapshot): void {
  const palette = ["#b88cff", "#fb9f59", "#8ab8ff", "#f45b78", "#34f5a5"];
  const items: Array<{ symbol: string; status: string; kind: string; color: string; active: boolean }> = [];
  const seen = new Set<string>();

  if (s.active) {
    seen.add(s.active.symbol);
    const kind = s.position ? "long" : s.preflight.failed ? "blocked" : "tracking";
    const status = s.position ? "LONG" : s.preflight.failed ? "BLOCKED" : "TRACKING";
    items.push({ symbol: s.active.symbol, status, kind, color: s.active.color || palette[0], active: true });
  }

  for (const tag of s.tags || []) {
    if (items.length >= 5) break;
    if (seen.has(tag.symbol)) continue;
    seen.add(tag.symbol);
    const c = palette[items.length % palette.length];
    items.push({
      symbol: tag.symbol,
      status: (tag.label || "SOL POOL").toUpperCase(),
      kind: (tag.kind || "pool").toLowerCase(),
      color: c,
      active: false,
    });
  }

  const defaults = ["SOL", "BONK", "WIF", "JUP", "RAY"];
  for (const sym of defaults) {
    if (items.length >= 5) break;
    if (seen.has(sym)) continue;
    seen.add(sym);
    items.push({ symbol: sym, status: "SOL POOL", kind: "pool", color: palette[items.length % palette.length], active: false });
  }

  const strip = document.querySelector("#pairStrip")!;
  strip.innerHTML = items
    .map(
      (it) => `
      <div class="pair-pill ${it.active ? "active" : ""}">
        <div class="pair-badge" style="--c:${it.color}">${it.symbol.slice(0, 1)}</div>
        <div class="pair-info">
          <div class="pair-sym">${it.symbol}/SOL</div>
          <div class="pair-status ${it.kind}">${it.status}</div>
        </div>
        ${sparkSvg(it.symbol, it.color)}
      </div>`,
    )
    .join("");
}

function renderFooterStrip(s: DeskSnapshot): void {
  const el = document.querySelector("#footerStrip")!;
  if (activeTab === "positions") {
    const pos = s.position;
    if (pos) {
      const pnlCls = pos.pnlUsd >= 0 ? "mint" : "red";
      el.innerHTML = `
        <div class="fstat"><label>Symbol</label><strong>${pos.symbol}/SOL</strong></div>
        <div class="fstat"><label>Position</label><strong>${pos.halved ? "50% left" : "100% open"}</strong></div>
        <div class="fstat"><label>Entry</label><strong>${fmtPrice(pos.entryPrice)}</strong></div>
        <div class="fstat"><label>Mark</label><strong>${fmtPrice(pos.price)}</strong></div>
        <div class="fstat"><label>Trade P&amp;L</label><strong class="${pnlCls}">${fmtMoney(pos.pnlUsd, true)}</strong></div>
        <div class="fstat"><label>Status</label><strong class="mint">${pos.trailPrice ? "TRAILING" : "LONG"}</strong></div>
      `;
    } else {
      el.innerHTML = `
        <div class="fstat"><label>Symbol</label><strong>${s.active ? `${s.active.symbol}/SOL` : "SOLANA"}</strong></div>
        <div class="fstat"><label>Position</label><strong>Flat</strong></div>
        <div class="fstat"><label>Entry</label><strong>—</strong></div>
        <div class="fstat"><label>Mark</label><strong>${s.active ? fmtPrice(s.active.price) : "—"}</strong></div>
        <div class="fstat"><label>Trade P&amp;L</label><strong>—</strong></div>
        <div class="fstat"><label>Status</label><strong class="mint">SCANNING</strong></div>
      `;
    }
  } else if (activeTab === "risk") {
    el.innerHTML = `
      <div class="fstat"><label>Risk / Trade</label><strong>0.25–0.5%</strong></div>
      <div class="fstat"><label>Daily Loss</label><strong class="red">Max 2%</strong></div>
      <div class="fstat"><label>Max Pos / Loss</label><strong>1 / 3 streak</strong></div>
      <div class="fstat"><label>SMC Score</label><strong>≥85 / 100</strong></div>
      <div class="fstat"><label>Exit A–F</label><strong>SL / TP / MSS</strong></div>
      <div class="fstat"><label>Risk veto</label><strong class="${s.preflight.failed ? "red" : "mint"}">${s.preflight.failed ? "BLOCKED" : "ACTIVE"}</strong></div>
    `;
  } else if (activeTab === "history") {
    const t = s.trades?.[0];
    if (t) {
      el.innerHTML = `
        <div class="fstat"><label>Asset</label><strong>${t.symbol}/SOL</strong></div>
        <div class="fstat"><label>Side</label><strong>${t.side.toUpperCase()}</strong></div>
        <div class="fstat"><label>Price</label><strong>${fmtPrice(t.price)}</strong></div>
        <div class="fstat"><label>Size</label><strong>${fmtMoney(t.sizeUsd)}</strong></div>
        <div class="fstat"><label>P&amp;L</label><strong class="${t.pnlUsd >= 0 ? "mint" : "red"}">${fmtMoney(t.pnlUsd, true)}</strong></div>
        <div class="fstat"><label>Reason</label><strong class="mint">${t.reason || "FILLED"}</strong></div>
      `;
    } else {
      el.innerHTML = `
        <div class="fstat"><label>Asset</label><strong>${s.active?.symbol || "—"}</strong></div>
        <div class="fstat"><label>Scanned</label><strong>${s.session.scanned}</strong></div>
        <div class="fstat"><label>Vetoes</label><strong class="red">${s.session.vetoes}</strong></div>
        <div class="fstat"><label>Exposure</label><strong>$0.00</strong></div>
        <div class="fstat"><label>Wallet</label><strong class="mint">${fmtMoney(s.wallet.equity)}</strong></div>
        <div class="fstat"><label>Result</label><strong class="mint">MONITORING</strong></div>
      `;
    }
  } else {
    const f = s.flows?.[0];
    el.innerHTML = `
      <div class="fstat"><label>Start</label><strong>${fmtMoney(s.wallet.startEquity)}</strong></div>
      <div class="fstat"><label>Cash</label><strong>${fmtMoney(s.wallet.cash)}</strong></div>
      <div class="fstat"><label>Equity</label><strong class="mint">${fmtMoney(s.wallet.equity)}</strong></div>
      <div class="fstat"><label>Last Event</label><strong>${f ? f.kind.toUpperCase() : "READY"}</strong></div>
      <div class="fstat"><label>Amount</label><strong>${f ? fmtMoney(f.amountUsd) : "—"}</strong></div>
      <div class="fstat"><label>Mode</label><strong class="mint">COMPOUNDING</strong></div>
    `;
  }
}

function renderSnapshot(s: DeskSnapshot): void {
  const prevVetoes = snap?.session.vetoes ?? s.session.vetoes;
  const prevEntries = snap?.session.entries ?? s.session.entries;
  const prevExits = snap?.session.exits ?? s.session.exits;
  snap = s;

  // Trigger real-event alert toast
  if (s.session.vetoes > prevVetoes && s.active) {
    showToast(
      `${s.active.symbol} blocked <span class="accent-red">RISK Veto · $0 exposed</span>`,
      `Equity at alert ${fmtMoney(s.wallet.equity)} · 10 agents online`,
      `veto-${s.session.vetoes}`,
    );
  } else if (s.session.entries > prevEntries && s.position) {
    showToast(
      `${s.position.symbol} LONG <span class="accent-mint">SMC · 0.5% risk</span>`,
      `Entry ${fmtPrice(s.position.entryPrice)} · Equity ${fmtMoney(s.wallet.equity)}`,
      `entry-${s.session.entries}`,
    );
  } else if (s.session.exits > prevExits) {
    showToast(
      `Position exited <span class="accent-orange">Wallet ${fmtMoney(s.wallet.equity)}</span>`,
      `Net P&L ${fmtMoney(s.wallet.netPnl, true)} · Profits rolled into next trade`,
      `exit-${s.session.exits}`,
    );
  }

  // Top bar
  document.querySelector("#topClock")!.textContent = fmtClock(s.serverTime || Date.now());
  document.querySelector("#agentsStatusText")!.textContent = s.paused ? "10 agents · paused" : "10 agents · auto";
  const pauseBtn = document.querySelector<HTMLButtonElement>("#pauseBtn")!;
  pauseBtn.textContent = s.paused ? "RESUME" : "PAUSE";
  pauseBtn.classList.toggle("paused", s.paused);

  // Pair strip
  renderPairs(s);

  // Portfolio card
  document.querySelector("#sessionRange")!.textContent = `${fmtHM(s.startedAt)} – ${fmtHM(s.serverTime || Date.now())}`;
  document.querySelector("#startEquity")!.textContent = `Start ${fmtMoney(s.wallet.startEquity)}`;
  const eqEl = document.querySelector("#walletEquity")!;
  eqEl.textContent = fmtMoney(s.wallet.equity);
  eqEl.classList.toggle("neg", s.wallet.netPnl < 0);

  const pnlEl = document.querySelector("#walletPnl")!;
  pnlEl.textContent = fmtMoney(s.wallet.netPnl, true);
  pnlEl.classList.toggle("neg", s.wallet.netPnl < 0);

  const roiEl = document.querySelector("#walletRoi")!;
  roiEl.textContent = `${s.wallet.roi >= 0 ? "+" : ""}${s.wallet.roi.toFixed(2)}%`;
  roiEl.classList.toggle("neg", s.wallet.roi < 0);

  document.querySelector("#walletMult")!.textContent = `${s.wallet.multiple.toFixed(2)}×`;

  const portBadge = document.querySelector("#portBadge")!;
  const portSym = document.querySelector("#portSym")!;
  portSym.textContent = `$${s.active?.symbol || "SOL"}`;
  portBadge.className = "port-badge";
  if (s.position) {
    portBadge.textContent = s.position.trailPrice ? "TRAIL" : "LONG";
    portBadge.classList.add(s.position.trailPrice ? "trail" : "long");
  } else if (s.preflight.failed || s.scene.vetoStamp) {
    portBadge.textContent = "VETO";
    portBadge.classList.add("veto");
  } else {
    portBadge.textContent = "CHECK";
  }

  // Session card
  document.querySelector("#sessionUp")!.textContent = fmtUptime(s.startedAt);
  document.querySelector("#scannedCount")!.textContent = String(s.session.scanned);
  document.querySelector("#vetoCount")!.textContent = String(s.session.vetoes);
  document.querySelector("#sessionPair")!.textContent = s.active ? `${s.active.symbol}/SOL` : "SOLANA/SOL";

  const sessPill = document.querySelector("#sessionPill")!;
  const sessKv = document.querySelector("#sessionKv")!;
  const sessBar = document.querySelector<HTMLDivElement>("#sessionBar")!;
  const sessAgent = document.querySelector("#sessionAgentTag")!;
  const sessStep = document.querySelector("#sessionStep")!;

  sessPill.className = "session-pill";
  sessBar.className = "session-bar-fill";
  sessAgent.className = "agent-tag";

  if (s.position) {
    const pos = s.position;
    sessPill.textContent = pos.trailPrice ? "TRAILING" : "LONG";
    sessPill.classList.add("long");
    sessBar.classList.add("long");
    sessBar.style.width = pos.halved ? "92%" : "68%";
    sessAgent.classList.add("long");
    sessAgent.textContent = pos.trailPrice ? "Trail stop" : "Hard stop";
    sessStep.textContent = fmtPrice(pos.trailPrice ?? pos.stopPrice);
    const pCls = pos.pnlUsd >= 0 ? "pass" : "fail";
    sessKv.innerHTML = `
      <div class="session-kv-row"><span>Position size</span><strong>${fmtMoney(pos.costUsd)} (0.5% risk)</strong></div>
      <div class="session-kv-row"><span>TP1 (50%)</span><strong>${pos.halved ? "Done (Trailing)" : fmtPrice(pos.halfPrice)}</strong></div>
      <div class="session-kv-row"><span>Trade P&amp;L</span><strong class="${pCls}">${fmtMoney(pos.pnlUsd, true)} (${pos.pnlPct >= 0 ? "+" : ""}${pos.pnlPct.toFixed(1)}%)</strong></div>
    `;
  } else {
    const a = statusText(s.checklist.authority);
    const l = statusText(s.checklist.liquidity);
    const t = statusText(s.checklist.top10);
    const vetoed = s.preflight.failed || a.cls === "fail" || l.cls === "fail" || t.cls === "fail";
    sessPill.textContent = vetoed ? "VETO" : "BUY · CHECK";
    if (vetoed) {
      sessPill.classList.add("veto");
      sessBar.classList.add("veto");
      sessBar.style.width = "100%";
      sessAgent.classList.add("veto");
      sessAgent.textContent = "No order sent";
      sessStep.textContent = "$0 risk";
    } else {
      const done = [a, l, t].filter((x) => x.cls === "pass").length;
      sessBar.style.width = `${30 + done * 22}%`;
      sessAgent.textContent = done >= 2 ? "RISK" : "SCOUT";
      sessStep.textContent = `${done + 1} / 4`;
    }
    sessKv.innerHTML = `
      <div class="session-kv-row"><span>RUG security</span><strong class="${a.cls}">${a.text}</strong></div>
      <div class="session-kv-row"><span>SMC Sweep/MSS</span><strong class="${l.cls}">${l.text}</strong></div>
      <div class="session-kv-row"><span>RISK 0.5% / -2%</span><strong class="${t.cls}">${t.text}</strong></div>
    `;
  }

  // Main Chart header
  const sym = s.active?.symbol || "SOLANA";
  const badge = document.querySelector<HTMLDivElement>("#chartBadge")!;
  badge.textContent = sym.slice(0, 1);
  badge.style.borderColor = s.active?.color || "#b88cff";
  badge.style.color = s.active?.color || "#b88cff";
  document.querySelector("#chartSym")!.textContent = `${sym}/SOL`;

  const pxEl = document.querySelector("#chartPrice")!;
  pxEl.textContent = s.active ? fmtPrice(s.active.price) : "—";
  pxEl.classList.toggle("down", s.chart.trend === "down");

  const ticksPill = document.querySelector("#liveTicksPill")!;
  const ticksTxt = document.querySelector("#liveTicksTxt")!;
  if (s.preflight.failed) {
    ticksPill.classList.add("veto");
    ticksTxt.textContent = "RISK veto";
  } else if (s.position) {
    ticksPill.classList.remove("veto");
    ticksTxt.textContent = s.position.trailPrice ? "Trailing 50%" : "Position live";
  } else {
    ticksPill.classList.remove("veto");
    ticksTxt.textContent = "Live ticks";
  }

  // Preflight HUD vs Position HUD
  const pfHud = document.querySelector<HTMLDivElement>("#preflightHud")!;
  const posHud = document.querySelector<HTMLDivElement>("#positionHud")!;
  if (s.position) {
    pfHud.classList.add("hidden");
    posHud.classList.remove("hidden");
    const pos = s.position;
    const pnlChip = document.querySelector("#posPnlChip")!;
    pnlChip.textContent = `P&L ${pos.symbol} ${fmtMoney(pos.pnlUsd, true)} (${pos.pnlPct >= 0 ? "+" : ""}${pos.pnlPct.toFixed(1)}%)`;
    pnlChip.classList.toggle("neg", pos.pnlUsd < 0);
    document.querySelector("#posEntryChip")!.textContent = `ENTRY ${fmtPrice(pos.entryPrice)}`;
    document.querySelector("#posHalfChip")!.textContent = pos.halved ? "✓ TP1 50% SOLD · TRAIL" : "TP1 · " + fmtPrice(pos.halfPrice);
    document.querySelector("#posTrailChip")!.textContent = pos.trailPrice
      ? `TRAIL · ${fmtPrice(pos.trailPrice)}`
      : `STRUCTURAL SL · ${fmtPrice(pos.stopPrice)}`;
  } else {
    posHud.classList.add("hidden");
    pfHud.classList.remove("hidden");
    const failedCheck = s.preflight.checks.find((c) => c.status === "fail");
    const runningCheck = s.preflight.checks.find((c) => c.status === "run");
    pfHud.classList.toggle("blocked", s.preflight.failed || Boolean(failedCheck));
    document.querySelector("#pfKicker")!.textContent =
      s.preflight.failed || failedCheck ? `${sym} / BLOCKED` : `${sym} / PREFLIGHT`;
    document.querySelector("#pfTitle")!.textContent = failedCheck
      ? failedCheck.label.slice(0, 22)
      : runningCheck
        ? runningCheck.label.slice(0, 22)
        : "Permissions";
    document.querySelector("#pfSub")!.textContent = failedCheck
      ? "RISK rule veto triggered"
      : s.active
        ? `Liq $${Math.round(s.active.liquidityUsd / 1000)}K · Real DEX`
        : "Authority & pool scan";
    document.querySelector("#pfPill")!.textContent =
      s.preflight.failed || failedCheck ? "$0 exposed · Blocked" : "Risk review";
  }

  // Agent Desk pipeline
  document.querySelector("#deskTok")!.textContent = s.active ? s.active.symbol : "AGENT DESK";
  const stageSteps = document.querySelectorAll<HTMLElement>("#pipeStages .pipe-step");
  const currentStage = s.position
    ? "SNIPER"
    : s.preflight.failed
      ? "RISK"
      : s.checklist.top10 === "run"
        ? "WHALE"
        : s.checklist.authority === "run"
          ? "RUG"
          : "SCOUT";
  stageSteps.forEach((step) => {
    const stName = step.dataset.stage || "";
    step.classList.remove("active", "veto");
    if (stName === currentStage) {
      step.classList.add(s.preflight.failed ? "veto" : "active");
    }
  });

  // Log list
  const logList = document.querySelector("#logList")!;
  logList.innerHTML = (s.logs || [])
    .slice(0, 7)
    .map((row) => {
      const col = AGENT_COLOR[row.agent] || "#43e8ff";
      let msgHtml = row.action;
      if (/veto|block|fail/i.test(row.action)) {
        msgHtml = `<span class="inline-badge block">BLOCK</span>${row.action}`;
      } else if (/buy|entry|long/i.test(row.action)) {
        msgHtml = `<span class="inline-badge buy">BUY</span>${row.action}`;
      } else if (/sell|sold|half|trail/i.test(row.action)) {
        msgHtml = `<span class="inline-badge sell">SELL</span>${row.action}`;
      } else if (/stop/i.test(row.action)) {
        msgHtml = `<span class="inline-badge stop">STOP</span>${row.action}`;
      }
      return `
        <div class="log-row">
          <span class="log-time">${fmtHM(row.ts)}</span>
          <span class="log-agent" style="color:${col}">${row.agent}</span>
          <span class="log-msg">${msgHtml}</span>
        </div>`;
    })
    .join("");

  // Market Trades
  const trades = (s.orderbook.trades || []).slice(0, 8);
  const newestTx = trades[0]?.tx || "";
  const isNew = newestTx !== "" && newestTx !== lastTradeTx;
  lastTradeTx = newestTx;
  const tradesList = document.querySelector("#tradesList")!;
  tradesList.innerHTML = trades
    .map((tr, i) => {
      const flash = isNew && i === 0 ? (tr.side === "buy" ? "flash-buy" : "flash-sell") : "";
      const sizeStr = tr.sizeUsd >= 1000 ? `$${(tr.sizeUsd / 1000).toFixed(1)}K` : `$${Math.round(tr.sizeUsd)}`;
      return `
        <div class="trade-row ${tr.side} ${flash}">
          <span>${fmtPrice(tr.price)}</span>
          <span>${sizeStr}</span>
          <span>${fmtHM(tr.ts)}</span>
        </div>`;
    })
    .join("");

  // Order Book (4 asks + mid + 4 bids with real cumulative totals & depth bars)
  const rawAsks = (s.orderbook.asks || []).slice(0, 4);
  let askAcc = 0;
  const asksWithTot = rawAsks.map((a) => {
    askAcc += a.size;
    return { ...a, total: askAcc };
  }).reverse();
  const maxAskTot = Math.max(1, askAcc);

  const rawBids = (s.orderbook.bids || []).slice(0, 4);
  let bidAcc = 0;
  const bidsWithTot = rawBids.map((b) => {
    bidAcc += b.size;
    return { ...b, total: bidAcc };
  });
  const maxBidTot = Math.max(1, bidAcc);

  document.querySelector("#obAsks")!.innerHTML = asksWithTot
    .map((a) => {
      const pct = a.depth > 0 && a.depth <= 1 ? Math.round(a.depth * 100) : Math.min(100, Math.round((a.total / maxAskTot) * 100));
      return `
        <div class="ob-row ask">
          <div class="depth-bar" style="width:${pct}%"></div>
          <span>${fmtPrice(a.price)}</span>
          <span>${Math.round(a.size).toLocaleString()}</span>
          <span>${Math.round(a.total).toLocaleString()}</span>
        </div>`;
    })
    .join("");

  const midEl = document.querySelector("#obMidPrice")!;
  const arrow = s.chart.trend === "down" ? "↓" : "↑";
  midEl.textContent = s.active ? `${fmtPrice(s.active.price)} ${arrow}` : "—";
  midEl.classList.toggle("down", s.chart.trend === "down");

  document.querySelector("#obBids")!.innerHTML = bidsWithTot
    .map((b) => {
      const pct = b.depth > 0 && b.depth <= 1 ? Math.round(b.depth * 100) : Math.min(100, Math.round((b.total / maxBidTot) * 100));
      return `
        <div class="ob-row bid">
          <div class="depth-bar" style="width:${pct}%"></div>
          <span>${fmtPrice(b.price)}</span>
          <span>${Math.round(b.size).toLocaleString()}</span>
          <span>${Math.round(b.total).toLocaleString()}</span>
        </div>`;
    })
    .join("");

  // Footer strip
  renderFooterStrip(s);
}

// Compute exact unscaled 1080x1350 anchor coordinates inside #deskRoot
function computeAnchors(): StageAnchors {
  const rootRect = deskRoot.getBoundingClientRect();
  // Map screen pixels back to the root's own CSS pixels (handles the portrait scale transform
  // and the fluid desktop layout alike).
  const sx = deskRoot.offsetWidth / Math.max(1, rootRect.width);
  const sy = deskRoot.offsetHeight / Math.max(1, rootRect.height);

  const rel = (el: Element) => {
    const r = el.getBoundingClientRect();
    return {
      x: (r.left - rootRect.left) * sx,
      y: (r.top - rootRect.top) * sy,
      w: r.width * sx,
      h: r.height * sy,
    };
  };

  const chartRect = rel(document.querySelector("#chartBody")!);
  const equityRect = rel(document.querySelector("#equityWrap")!);
  const sessionRect = rel(document.querySelector("#sessionCard")!);
  const slotEls = Array.from(document.querySelectorAll("#agentSlots .agent-slot"));
  const slots = slotEls.map((el) => {
    const r = rel(el);
    return { x: r.x + r.w * 0.5, y: r.y + r.h - 20 };
  });

  return { chartRect, equityRect, sessionRect, slots };
}

// Footer tab clicks
document.querySelector("#footerTabs")!.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".ftab");
  if (!btn) return;
  const tab = btn.dataset.tab as typeof activeTab;
  if (!tab) return;
  activeTab = tab;
  document.querySelectorAll(".ftab").forEach((b) => b.classList.toggle("active", b === btn));
  if (snap) renderFooterStrip(snap);
});

// Controls
function sendWs(payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  } else {
    void fetch("/api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => undefined);
  }
}

document.querySelector("#pauseBtn")!.addEventListener("click", () => {
  if (!snap) return;
  sendWs({ type: "pause", paused: !snap.paused });
});

document.querySelector("#checkBtn")!.addEventListener("click", () => {
  sendWs({ type: "check" });
});

const installBtn = document.querySelector<HTMLButtonElement>("#installBtn")!;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredPrompt = event as BeforeInstallPromptEvent;
  installBtn.style.display = "inline-block";
});

installBtn.addEventListener("click", async () => {
  if (!deferredPrompt) return;
  await deferredPrompt.prompt();
  deferredPrompt = null;
  installBtn.style.display = "none";
});

if ("serviceWorker" in navigator) {
  // Reload once when a new service worker takes control so installed PWAs / open tabs
  // pick up the new version immediately.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        void reg.update().catch(() => undefined);
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") void reg.update().catch(() => undefined);
        });
      })
      .catch(() => undefined);
  });
}

// WebSocket connection with auto-reconnect
function connect(): void {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as { type?: string; payload?: DeskSnapshot };
      if (msg.type === "state" && msg.payload) renderSnapshot(msg.payload);
    } catch {
      // ignore malformed packet
    }
  };
  ws.onclose = () => {
    window.setTimeout(connect, 2000);
  };
}

connect();

// Initial snapshot fetch
void fetch("/api/snapshot")
  .then((r) => r.json())
  .then((d: DeskSnapshot) => renderSnapshot(d))
  .catch(() => undefined);

// 60fps animation loop
let cachedAnchors: StageAnchors | null = null;
let lastAnchorMeasure = 0;

function tick(now: number): void {
  if (snap) {
    if (!cachedAnchors || now - lastAnchorMeasure > 1000) {
      cachedAnchors = computeAnchors();
      lastAnchorMeasure = now;
    }
    const chartGeom = drawMainChart(mainChartCanvas, snap, now);
    const equityGeom = drawEquityChart(equityCanvas, snap, now);
    choreographer.frame(agentCanvas, snap, cachedAnchors, chartGeom, equityGeom, now);
    document.querySelector("#deskTicker")!.textContent = choreographer.getTicker();
  }
  requestAnimationFrame(tick);
}

requestAnimationFrame(tick);
