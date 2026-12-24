import "./styles.css";
import { AgentChoreographer, AGENT_COLOR, DESK_AGENTS, type StageAnchors } from "./agents.ts";
import { drawEquityChart, drawMainChart, fmtPrice } from "./chart.ts";
import type { ScalperSnapshot } from "./types.ts";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("Missing #app");

app.innerHTML = `
  <div class="desk-root" id="deskRoot">
    <!-- Notification Toast -->
    <div class="alert-toast" id="alertToast">
      <div class="toast-icon"><div class="bot-avatar"><i></i><i></i></div></div>
      <div class="toast-body">
        <div class="toast-top">
          <span>Sonfack Desk · Scalper MT5</span>
          <span class="mono" id="toastTime">00:00</span>
        </div>
        <div class="toast-headline" id="toastHeadline">Sonfack Desk · En direct</div>
        <div class="toast-sub" id="toastSub">Prix réels temps réel · Or, Indices, Forex</div>
      </div>
    </div>

    <!-- ROW 1: BARRE SUPÉRIEURE -->
    <header class="topbar">
      <div class="brand-wrap">
        <div class="bot-avatar"><i></i><i></i></div>
        <span class="brand-title">Sonfack Desk</span>
        <span class="brand-sub">Scalper MT5</span>
        <nav class="top-nav">
          <button class="nav-item active" id="navScalp" type="button">Scalping</button>
          <button class="nav-item" id="navMt5" type="button">Connecter MT5</button>
        </nav>
      </div>
      <div class="top-right">
        <div class="agents-pill"><span class="dot"></span><span id="agentsStatusText">6 agents · auto</span></div>
        <button class="ctrl-btn" id="checkBtn" type="button" title="Forcer un scan">SCAN</button>
        <button class="ctrl-btn" id="pauseBtn" type="button" title="Pause / Reprise">PAUSE</button>
        <button class="ctrl-btn" id="installBtn" type="button" style="display:none;">APP</button>
        <div class="top-clock" id="topClock">--:-- KWT</div>
      </div>
    </header>

    <!-- ROW 2: BANDEAU MULTI-MARCHÉS (8 INSTRUMENTS CLIQUABLES) -->
    <section class="pair-strip scalper-strip" id="pairStrip"></section>

    <!-- ROW 3: PORTEFEUILLE + DUO D'AGENTS (EXÉCUTEUR & ANALYSTE) -->
    <section class="top-metrics">
      <div class="panel portfolio-card">
        <div class="card-head">
          <div class="card-head-left">
            <span class="card-title">Portefeuille Démo</span>
            <span class="session-range" id="sessionRange">Jour Koweït</span>
            <div class="port-status-track">
              <span class="port-badge" id="portBadge">SCAN</span>
              <span class="port-sym-pill" id="portSym">XAUUSD</span>
            </div>
          </div>
          <span class="start-equity" id="startEquity">Départ 100,00 $</span>
        </div>
        <div class="portfolio-body">
          <div class="wallet-col">
            <div>
              <div class="wallet-label">Capital virtuel</div>
              <div class="wallet-equity" id="walletEquity">100,00 $</div>
              <div class="wallet-pnl-row">
                <span>P&amp;L du jour (obj +32 $)</span>
                <strong id="walletDailyPnl">+0,00 $</strong>
              </div>
            </div>
            <div class="wallet-subgrid">
              <div>
                <label>P&amp;L net</label>
                <strong id="walletPnl">+0,00 $</strong>
              </div>
              <div>
                <label>Winrate</label>
                <strong class="white" id="walletWinrate">0% (0)</strong>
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
          <span class="card-title">Duo d'Agents</span>
          <span class="session-up" id="sessionUp">0h 00m</span>
        </div>
        <div class="session-counts">
          <span>Trades <strong id="tradesCount">0</strong></span>
          <span>Flux live <strong class="mint" id="liveFeedsCount">0/8</strong></span>
        </div>
        <div class="session-pair-row">
          <span class="session-pair-name" id="sessionPair">EXÉCUTEUR</span>
          <span class="session-pill" id="sessionPill">PRÊT</span>
        </div>
        <div class="session-kv" id="sessionKv">
          <div class="session-kv-row"><span>Position active</span><strong>Aucune (en attente)</strong></div>
          <div class="session-kv-row"><span>Prochain (Analyste)</span><strong class="run">Scan en cours...</strong></div>
          <div class="session-kv-row"><span>Objectif jour</span><strong>0,00 $ / +32,00 $</strong></div>
        </div>
        <div>
          <div class="session-bar-track"><div class="session-bar-fill" id="sessionBar"></div></div>
          <div class="session-foot">
            <span class="agent-tag" id="sessionAgentTag">ANALYSTE</span>
            <span id="sessionStep">Obj +32 $ / jour</span>
          </div>
        </div>
      </div>
    </section>

    <!-- ROW 4: GRAPHIQUE PRINCIPAL EN BOUGIES 1M -->
    <section class="panel chart-panel">
      <div class="chart-head">
        <div class="chart-head-left">
          <div class="chart-sym-badge" id="chartBadge">X</div>
          <span class="chart-sym" id="chartSym">XAUUSD</span>
          <span class="chart-price" id="chartPrice">—</span>
          <span class="live-ticks-pill" id="liveTicksPill"><i></i><span id="liveTicksTxt">Flux réel</span></span>
        </div>
        <div class="chart-legend">
          <span class="leg-ma5" id="chartSpreadTxt">Spread —</span>
          <span class="leg-ma13">— EMA 9 / 21</span>
          <span class="leg-vol" id="chartSourceTxt">OANDA / Swissquote</span>
        </div>
      </div>
      <div class="chart-body" id="chartBody">
        <canvas id="mainChart"></canvas>

        <!-- HUD Position active -->
        <div class="position-hud hidden" id="positionHud">
          <div class="pos-chip pnl" id="posPnlChip">P&amp;L +0,00 $</div>
          <div class="pos-chip entry" id="posEntryChip">ENTRÉE —</div>
          <div class="pos-chip half" id="posTpChip">TP milieu</div>
          <div class="pos-chip trail" id="posSlChip">SL -1,75 $ · 0s / 150s</div>
        </div>

        <!-- HUD Prochain Signal préparé par l'Analyste (affiché quand flat) -->
        <div class="position-hud" id="analystHud">
          <div class="pos-chip entry" id="analystChip">ANALYSTE · Scan multi-marchés...</div>
          <div class="pos-chip half" id="analystScoreChip">EMA 9/21 · RSI 7 · Spread</div>
        </div>
      </div>
    </section>

    <!-- ROW 5: BUREAU DES AGENTS ANIMÉS -->
    <section class="panel agent-desk" id="agentDesk">
      <div class="desk-head">
        <div class="desk-pipeline">
          <span class="desk-tok" id="deskTok">SCALPER MT5</span>
          <div class="pipe-stages" id="pipeStages">
            <span class="pipe-step active" data-stage="ANALYSTE">ANALYSTE</span>
            <span class="pipe-step" data-stage="EXÉCUTEUR">EXÉCUTEUR</span>
            <span class="pipe-step" data-stage="RISQUE">RISQUE</span>
            <span class="pipe-step" data-stage="SORTIE">SORTIE</span>
          </div>
        </div>
        <div class="desk-ticker" id="deskTicker">ANALYSTE / Scan temps réel des marchés</div>
      </div>
      <div class="agent-slots" id="agentSlots"></div>
    </section>

    <!-- ROW 6: 3 COLONNES (JOURNAL · MARCHÉS / ANALYSTE · TRADES CLÔTURÉS) -->
    <section class="bottom-row">
      <div class="panel data-card">
        <div class="data-head">
          <h3>Journal des Agents</h3>
          <span class="meta">Temps réel</span>
        </div>
        <div class="log-list" id="logList"></div>
      </div>

      <div class="panel data-card">
        <div class="data-head">
          <h3>Radar Analyste (8 marchés)</h3>
          <span class="meta muted" id="radarMeta">Bid / Ask</span>
        </div>
        <div class="tbl-head"><span>Actif</span><span>Prix / Spread</span><span>Score</span></div>
        <div class="trades-list" id="radarList"></div>
      </div>

      <div class="panel data-card">
        <div class="data-head">
          <h3>Historique des Scalps</h3>
          <span class="meta muted" id="histMeta">0 trades</span>
        </div>
        <div class="tbl-head"><span>Actif / Sens</span><span>Durée / Motif</span><span>P&amp;L</span></div>
        <div class="trades-list" id="historyList"></div>
      </div>
    </section>

    <!-- ROW 7: ONGLETS BAS + CONNECTER MT5 (BIENTÔT DISPONIBLE) -->
    <section class="panel footer-panel" id="footerPanel">
      <div class="footer-tabs-row">
        <div class="footer-tabs" id="footerTabs">
          <button class="ftab active" data-tab="position" type="button">Position</button>
          <button class="ftab" data-tab="rules" type="button">Stratégie</button>
          <button class="ftab" data-tab="mt5" type="button">Connecter MT5</button>
        </div>
        <div class="risk-enabled"><i></i> Obj +32 $/jour · Aucun stop perte jour</div>
      </div>
      <div class="footer-strip" id="footerStrip"></div>
    </section>

    <!-- OVERLAY ANIMATIONS 60FPS -->
    <canvas id="agentCanvas" width="1080" height="1350"></canvas>
  </div>
`;

const slotsEl = document.querySelector<HTMLDivElement>("#agentSlots")!;
slotsEl.innerHTML = DESK_AGENTS.map(
  (a) => `<div class="agent-slot" data-slot="${a.id}" style="--c:${a.color}"><span class="slot-label">${a.id}</span></div>`,
).join("");

const deskRoot = document.querySelector<HTMLDivElement>("#deskRoot")!;
const mainChartCanvas = document.querySelector<HTMLCanvasElement>("#mainChart")!;
const equityCanvas = document.querySelector<HTMLCanvasElement>("#equityCanvas")!;
const agentCanvas = document.querySelector<HTMLCanvasElement>("#agentCanvas")!;
const choreographer = new AgentChoreographer();

let snap: ScalperSnapshot | null = null;
let activeTab: "position" | "rules" | "mt5" = "position";
let ws: WebSocket | null = null;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let toastTimer: number | null = null;
let lastToastKey = "";

const wideQuery = window.matchMedia("(orientation: landscape) and (min-width: 960px) and (min-height: 500px)");
function fitViewport(): void {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (wideQuery.matches) {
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

function fmtUsd(n: number, signed = false): string {
  if (!Number.isFinite(n)) return "0,00 $";
  const abs = Math.abs(n).toFixed(2).replace(".", ",");
  if (n < 0) return `-${abs} $`;
  return signed ? `+${abs} $` : `${abs} $`;
}

function fmtHM(ts: number): string {
  return new Date(ts).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function fmtUptime(startedAt: number): string {
  const mins = Math.max(0, Math.floor((Date.now() - startedAt) / 60_000));
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
}

function showToast(headlineHtml: string, sub: string, key: string): void {
  if (key === lastToastKey) return;
  lastToastKey = key;
  const el = document.querySelector<HTMLDivElement>("#alertToast")!;
  document.querySelector("#toastTime")!.textContent = fmtHM(Date.now());
  document.querySelector("#toastHeadline")!.innerHTML = headlineHtml;
  document.querySelector("#toastSub")!.textContent = sub;
  el.classList.add("show");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), 3600);
}

function renderPairs(s: ScalperSnapshot): void {
  const strip = document.querySelector("#pairStrip")!;
  strip.innerHTML = (s.symbols || [])
    .map((sym) => {
      const isActive = sym.symbol === s.selectedSymbol;
      const stCls =
        sym.statusLabel === "EN COURS"
          ? "long"
          : sym.statusLabel === "PRÊT"
            ? "mint"
            : sym.marketOpen
              ? "tracking"
              : "blocked";
      return `
        <button type="button" class="pair-pill ${isActive ? "active" : ""}" data-sym="${sym.symbol}">
          <div class="pair-badge" style="--c:${sym.color}">${sym.symbol.slice(0, 1)}</div>
          <div class="pair-info">
            <div class="pair-sym">${sym.symbol}</div>
            <div class="pair-status ${stCls}">${sym.marketOpen ? `${fmtPrice(sym.mid, sym.decimals)} · ${sym.rangeState && sym.rangeState !== "—" ? sym.rangeState : sym.statusLabel}${sym.statusLabel === "PRÊT" ? " · PRÊT" : ""}` : "FERMÉ"}</div>
          </div>
        </button>`;
    })
    .join("");
}

function renderFooterStrip(s: ScalperSnapshot): void {
  const el = document.querySelector("#footerStrip")!;
  if (activeTab === "mt5") {
    el.innerHTML = `
      <div class="mt5-placeholder">
        <div class="mt5-badge">BIENTÔT DISPONIBLE</div>
        <div class="mt5-copy">
          <strong>Connexion MetaTrader 5 (MT5)</strong> — Le scalper fonctionne actuellement sur un compte virtuel de 100 $ avec les vrais prix en direct (Or, Indices, Forex). La liaison avec votre courtier MT5 sera activée dans une prochaine étape. Aucun identifiant n'est demandé pour le moment.
        </div>
      </div>`;
    return;
  }
  if (activeTab === "rules") {
    el.innerHTML = `
      <div class="fstat"><label>Stratégie</label><strong class="mint">Scalping en RANGE uniquement</strong></div>
      <div class="fstat"><label>Détection range</label><strong>20–60 bougies 1m · ≥2 touches haut et bas</strong></div>
      <div class="fstat"><label>Entrées</label><strong>ACHAT 20 % bas · VENTE 20 % haut (rejet)</strong></div>
      <div class="fstat"><label>Cible</label><strong class="mint">Milieu du range (≈ +1,50–2,00 $)</strong></div>
      <div class="fstat"><label>Stop</label><strong>Hors du bord joué + tampon ATR + spread</strong></div>
      <div class="fstat"><label>Cassure</label><strong class="mint">CASSURE : clôture immédiate (gain ou perte), symbole bloqué</strong></div>
      <div class="fstat"><label>Break-even</label><strong>+0,15 $ dès +1,10 $</strong></div>
      <div class="fstat"><label>Sortie Temps</label><strong>5 min max</strong></div>
      <div class="fstat"><label>Objectif Jour</label><strong class="mint">+32,00 $ (Koweït)</strong></div>
      <div class="fstat"><label>Limite Perte Jour</label><strong>Désactivée</strong></div>
      <div class="fstat"><label>Garde-fou Ticks</label><strong class="mint">Actif (${s.feed.guardRejects} rejetés)</strong></div>`;
    return;
  }
  const pos = s.position;
  if (pos) {
    const hold = Math.max(0, Math.round((Date.now() - pos.openedAt) / 1000));
    el.innerHTML = `
      <div class="fstat"><label>Actif</label><strong>${pos.symbol} (${pos.direction})</strong></div>
      <div class="fstat"><label>Volume</label><strong>${pos.lotSize} lot · Marge ${fmtUsd(pos.marginUsd)}</strong></div>
      <div class="fstat"><label>Entrée</label><strong>${fmtPrice(pos.entryPrice)}</strong></div>
      <div class="fstat"><label>Prix actuel</label><strong>${fmtPrice(pos.markPrice)}</strong></div>
      <div class="fstat"><label>P&amp;L Latent</label><strong class="${pos.pnlUsd >= 0 ? "mint" : "red"}">${fmtUsd(pos.pnlUsd, true)}</strong></div>
      <div class="fstat"><label>Temps</label><strong>${hold}s / ${pos.maxHoldSec}s</strong></div>`;
  } else {
    const p = s.nextProposal;
    el.innerHTML = `
      <div class="fstat"><label>Position</label><strong>Aucune (Flat)</strong></div>
      <div class="fstat"><label>Prochain Signal</label><strong class="mint">${p ? `${p.direction} ${p.symbol} (${p.score}/100)` : "Scan en cours"}</strong></div>
      <div class="fstat"><label>Spread estimé</label><strong>${p ? fmtUsd(p.spreadUsd) : "—"}</strong></div>
      <div class="fstat"><label>Solde libre</label><strong>${fmtUsd(s.wallet.cash)}</strong></div>
      <div class="fstat"><label>P&amp;L Jour</label><strong class="${s.wallet.dailyPnlUsd >= 0 ? "mint" : "red"}">${fmtUsd(s.wallet.dailyPnlUsd, true)}</strong></div>
      <div class="fstat"><label>Statut</label><strong class="mint">${s.wallet.dailyTargetReached ? "OBJ +32 $ ATTEINT" : s.paused ? "EN PAUSE" : "EN DIRECT"}</strong></div>`;
  }
}

function motifLabel(r: string): string {
  return r === "CASSURE" ? "CASSURE" : r === "TP" ? "TP" : r === "SL" ? "SL" : r === "BE" ? "BE" : r === "TIME" ? "TEMPS" : r;
}

function renderSnapshot(s: ScalperSnapshot): void {
  const prevEntries = snap?.session.entries ?? s.session.entries;
  const prevExits = snap?.session.exits ?? s.session.exits;
  snap = s;

  if (s.session.entries > prevEntries && s.position) {
    showToast(
      `${s.position.direction} ${s.position.symbol}${s.position.edge ? ` · ${s.position.edge} du range` : ""} <span class="accent-mint">TP +${s.position.targetUsd.toFixed(2)} $ / SL -${s.position.stopUsd.toFixed(2)} $</span>`,
      `Entrée ${fmtPrice(s.position.entryPrice)} · ${s.position.lotSize} lot · Spread ${fmtUsd(s.position.spreadAtEntryUsd)}`,
      `entry-${s.session.entries}`,
    );
  } else if (s.session.exits > prevExits && s.trades[0]) {
    const t = s.trades[0];
    showToast(
      `Clôture ${t.symbol} <span class="${t.pnlUsd >= 0 ? "accent-mint" : "accent-red"}">${fmtUsd(t.pnlUsd, true)}</span>`,
      `Motif : ${motifLabel(t.exitReason)} (${t.holdSec}s) · Capital ${fmtUsd(s.wallet.equity)}`,
      `exit-${s.session.exits}`,
    );
  }

  document.querySelector("#topClock")!.textContent = `${s.kuwaitTime.slice(0, 5)} KWT`;
  document.querySelector("#agentsStatusText")!.textContent = s.paused ? "6 agents · pause" : "6 agents · direct";
  const pauseBtn = document.querySelector<HTMLButtonElement>("#pauseBtn")!;
  pauseBtn.textContent = s.paused ? "REPRENDRE" : "PAUSE";
  pauseBtn.classList.toggle("paused", s.paused);

  renderPairs(s);

  // Portfolio
  document.querySelector("#sessionRange")!.textContent = `Koweït ${s.kuwaitDate}`;
  document.querySelector("#startEquity")!.textContent = `Départ ${fmtUsd(s.wallet.startEquity)}`;
  const eqEl = document.querySelector("#walletEquity")!;
  eqEl.textContent = fmtUsd(s.wallet.equity);
  eqEl.classList.toggle("neg", s.wallet.netPnl < 0);

  const dpEl = document.querySelector("#walletDailyPnl")!;
  dpEl.textContent = `${fmtUsd(s.wallet.dailyPnlUsd, true)} / +32 $`;
  dpEl.classList.toggle("neg", s.wallet.dailyPnlUsd < 0);

  const pnlEl = document.querySelector("#walletPnl")!;
  pnlEl.textContent = fmtUsd(s.wallet.netPnl, true);
  pnlEl.classList.toggle("neg", s.wallet.netPnl < 0);

  document.querySelector("#walletWinrate")!.textContent = `${s.wallet.winRatePct.toFixed(0)}% (${s.wallet.wins}G/${s.wallet.losses}P)`;

  const portBadge = document.querySelector("#portBadge")!;
  portBadge.className = "port-badge";
  document.querySelector("#portSym")!.textContent = s.position?.symbol ?? s.selectedSymbol;
  if (s.wallet.dailyTargetReached) {
    portBadge.textContent = "OBJ +32 $";
    portBadge.classList.add("long");
  } else if (s.position) {
    portBadge.textContent = s.position.direction;
    portBadge.classList.add("long");
  } else {
    portBadge.textContent = "SCAN";
  }

  // Duo d'agents card
  document.querySelector("#sessionUp")!.textContent = fmtUptime(s.startedAt);
  document.querySelector("#tradesCount")!.textContent = String(s.wallet.totalTrades);
  document.querySelector("#liveFeedsCount")!.textContent = `${s.feed.liveSymbols}/${s.feed.totalSymbols}`;

  const sessPair = document.querySelector("#sessionPair")!;
  const sessPill = document.querySelector("#sessionPill")!;
  const sessKv = document.querySelector("#sessionKv")!;
  const sessBar = document.querySelector<HTMLDivElement>("#sessionBar")!;
  const sessAgent = document.querySelector("#sessionAgentTag")!;
  const sessStep = document.querySelector("#sessionStep")!;
  sessPill.className = "session-pill";
  sessBar.className = "session-bar-fill";
  sessAgent.className = "agent-tag";

  const pctDaily = Math.max(0, Math.min(100, (s.wallet.dailyPnlUsd / s.wallet.dailyTargetUsd) * 100));
  const nextTxt = s.nextProposal
    ? `${s.nextProposal.direction} ${s.nextProposal.symbol} (${s.nextProposal.score}/100)`
    : "Scan en cours...";

  if (s.wallet.dailyTargetReached) {
    sessPair.textContent = "OBJECTIF ATTEINT";
    sessPill.textContent = "+32 $ BLOQUÉ";
    sessPill.classList.add("long");
    sessBar.classList.add("long");
    sessBar.style.width = "100%";
    sessAgent.textContent = "REPRISE DEMAIN";
    sessStep.textContent = "00h00 Koweït";
    sessKv.innerHTML = `
      <div class="session-kv-row"><span>Profit du jour</span><strong class="pass">${fmtUsd(s.wallet.dailyPnlUsd, true)}</strong></div>
      <div class="session-kv-row"><span>Règle Mol</span><strong class="pass">Pause auto à +32 $</strong></div>
      <div class="session-kv-row"><span>Reprise</span><strong>Demain 00h00 KWT</strong></div>`;
  } else if (s.position) {
    const pos = s.position;
    const hold = Math.max(0, Math.round((Date.now() - pos.openedAt) / 1000));
    sessPair.textContent = `EXÉCUTEUR · ${pos.symbol}`;
    sessPill.textContent = `${pos.direction} · ${hold}s`;
    sessPill.classList.add("long");
    sessBar.classList.add("long");
    sessBar.style.width = `${Math.min(100, (hold / pos.maxHoldSec) * 100)}%`;
    sessAgent.classList.add("long");
    sessAgent.textContent = "ANALYSTE PRÉPARE";
    sessStep.textContent = nextTxt;
    sessKv.innerHTML = `
      <div class="session-kv-row"><span>P&amp;L Trade</span><strong class="${pos.pnlUsd >= 0 ? "pass" : "fail"}">${fmtUsd(pos.pnlUsd, true)}</strong></div>
      <div class="session-kv-row"><span>TP / SL</span><strong>+${pos.targetUsd.toFixed(2)} $ / ${pos.breakEvenArmed ? "BE +0,15 $" : "-" + pos.stopUsd.toFixed(2) + " $"}</strong></div>
      ${pos.edge ? `<div class="session-kv-row"><span>Range joué</span><strong class="run">${pos.edge} du range</strong></div>` : ""}
      <div class="session-kv-row"><span>Prochain signal</span><strong class="run">${nextTxt}</strong></div>`;
  } else {
    sessPair.textContent = "ANALYSTE · SCAN";
    sessPill.textContent = s.nextProposal ? "SIGNAL PRÊT" : "VEILLE";
    sessBar.style.width = `${Math.max(12, pctDaily)}%`;
    sessAgent.textContent = "OBJECTIF JOUR";
    sessStep.textContent = `${fmtUsd(s.wallet.dailyPnlUsd, true)} / +32 $`;
    sessKv.innerHTML = `
      <div class="session-kv-row"><span>Exécuteur</span><strong>Prêt (1 trade max)</strong></div>
      <div class="session-kv-row"><span>Prochain signal</span><strong class="run">${nextTxt}</strong></div>
      <div class="session-kv-row"><span>Garde-fou</span><strong class="pass">Actif (${s.feed.liveSymbols} flux live)</strong></div>`;
  }

  // Main chart header
  const sym = s.chart.symbol;
  const specRow = s.symbols.find((x) => x.symbol === sym);
  const badge = document.querySelector<HTMLDivElement>("#chartBadge")!;
  badge.textContent = sym.slice(0, 1);
  badge.style.borderColor = specRow?.color ?? "#43f0ff";
  badge.style.color = specRow?.color ?? "#43f0ff";
  document.querySelector("#chartSym")!.textContent = `${sym} · ${s.chart.label}`;
  const pxEl = document.querySelector("#chartPrice")!;
  pxEl.textContent = fmtPrice(s.chart.mid, s.chart.decimals);
  pxEl.classList.toggle("down", s.chart.trend === "down");

  const ticksPill = document.querySelector("#liveTicksPill")!;
  const ticksTxt = document.querySelector("#liveTicksTxt")!;
  ticksPill.classList.toggle("veto", !s.chart.marketOpen);
  ticksTxt.textContent = s.chart.marketOpen ? "Prix réel LIVE" : "Marché fermé";
  document.querySelector("#chartSpreadTxt")!.textContent = `Spread ${fmtUsd(s.chart.spreadUsd)}`;
  document.querySelector("#chartSourceTxt")!.textContent = s.chart.sourceLabel;

  // Chart HUDs
  const posHud = document.querySelector<HTMLDivElement>("#positionHud")!;
  const anaHud = document.querySelector<HTMLDivElement>("#analystHud")!;
  if (s.position && s.position.symbol === sym) {
    posHud.classList.remove("hidden");
    anaHud.classList.add("hidden");
    const pos = s.position;
    const hold = Math.max(0, Math.round((Date.now() - pos.openedAt) / 1000));
    const pnlChip = document.querySelector("#posPnlChip")!;
    pnlChip.textContent = `${pos.direction} ${pos.symbol} ${fmtUsd(pos.pnlUsd, true)}`;
    pnlChip.classList.toggle("neg", pos.pnlUsd < 0);
    document.querySelector("#posEntryChip")!.textContent = `ENTRÉE ${fmtPrice(pos.entryPrice, s.chart.decimals)}`;
    document.querySelector("#posTpChip")!.textContent = `TP +${pos.targetUsd.toFixed(2)} $ (${fmtPrice(pos.targetPrice, s.chart.decimals)})`;
    document.querySelector("#posSlChip")!.textContent = `${pos.breakEvenArmed ? "BE +0,15 $" : "SL -" + pos.stopUsd.toFixed(2) + " $"} · ${hold}s / ${pos.maxHoldSec}s`;
  } else {
    posHud.classList.add("hidden");
    anaHud.classList.remove("hidden");
    document.querySelector("#analystChip")!.textContent = s.nextProposal
      ? `ANALYSTE · Prochain : ${s.nextProposal.direction} ${s.nextProposal.symbol}${s.nextProposal.edge ? ` · joue le ${s.nextProposal.edge} du range` : ""} (${s.nextProposal.score}/100)`
      : `ANALYSTE · ${s.scene.analystStatus}`;
    document.querySelector("#analystScoreChip")!.textContent = s.nextProposal
      ? s.nextProposal.reason
      : `Bid ${fmtPrice(s.chart.bid, s.chart.decimals)} / Ask ${fmtPrice(s.chart.ask, s.chart.decimals)}`;
  }

  // Pipeline steps
  document.querySelector("#deskTok")!.textContent = sym;
  const activeStage = s.position ? "EXÉCUTEUR" : s.nextProposal ? "RISQUE" : "ANALYSTE";
  document.querySelectorAll<HTMLElement>("#pipeStages .pipe-step").forEach((el) => {
    el.classList.toggle("active", el.dataset.stage === activeStage);
  });

  // Logs
  document.querySelector("#logList")!.innerHTML = (s.logs || [])
    .slice(0, 8)
    .map((row) => {
      const col = AGENT_COLOR[row.agent] || "#43f0ff";
      return `
        <div class="log-row">
          <span class="log-time">${fmtHM(row.ts)}</span>
          <span class="log-agent" style="color:${col}">${row.agent}</span>
          <span class="log-msg">${row.action}</span>
        </div>`;
    })
    .join("");

  // Radar Analyste (8 marchés)
  document.querySelector("#radarList")!.innerHTML = (s.symbols || [])
    .map((r) => {
      const cls = r.direction === "BUY" ? "buy" : r.direction === "SELL" ? "sell" : "";
      const rs = r.rangeState && r.rangeState !== "—" ? r.rangeState : "";
      const scoreTxt = !r.marketOpen ? "FERMÉ" : `${rs || r.statusLabel}${r.statusLabel === "PRÊT" ? ` · ${r.direction ?? ""} ${r.score}` : ""}`;
      return `
        <div class="trade-row ${cls}" data-sym="${r.symbol}" style="cursor:pointer;">
          <span><strong>${r.symbol}</strong></span>
          <span>${r.marketOpen ? `${fmtPrice(r.mid, r.decimals)} · ${fmtUsd(r.spreadUsd)}` : "Marché fermé"}</span>
          <span>${scoreTxt}</span>
        </div>`;
    })
    .join("");

  // Historique des scalps
  document.querySelector("#histMeta")!.textContent = `${s.wallet.totalTrades} trades`;
  const histEl = document.querySelector("#historyList")!;
  if (!s.trades || s.trades.length === 0) {
    histEl.innerHTML = `<div class="trade-row"><span>En attente du 1er scalp</span><span>—</span><span>—</span></div>`;
  } else {
    histEl.innerHTML = s.trades
      .slice(0, 10)
      .map((t) => `
        <div class="trade-row ${t.pnlUsd >= 0 ? "buy" : "sell"}">
          <span>${t.symbol} ${t.direction}</span>
          <span>${t.holdSec}s · ${motifLabel(t.exitReason)}</span>
          <span>${fmtUsd(t.pnlUsd, true)}</span>
        </div>`)
      .join("");
  }

  renderFooterStrip(s);
}

function computeAnchors(): StageAnchors {
  const rootRect = deskRoot.getBoundingClientRect();
  const sx = deskRoot.offsetWidth / Math.max(1, rootRect.width);
  const sy = deskRoot.offsetHeight / Math.max(1, rootRect.height);
  const rel = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { x: (r.left - rootRect.left) * sx, y: (r.top - rootRect.top) * sy, w: r.width * sx, h: r.height * sy };
  };
  const slotEls = Array.from(document.querySelectorAll("#agentSlots .agent-slot"));
  return {
    chartRect: rel(document.querySelector("#chartBody")!),
    equityRect: rel(document.querySelector("#equityWrap")!),
    sessionRect: rel(document.querySelector("#sessionCard")!),
    slots: slotEls.map((el) => { const r = rel(el); return { x: r.x + r.w * 0.5, y: r.y + r.h - 20 }; }),
  };
}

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

// Clickable symbols in strip & radar
document.querySelector("#pairStrip")!.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-sym]");
  if (btn?.dataset.sym) sendWs({ type: "select", symbol: btn.dataset.sym });
});
document.querySelector("#radarList")!.addEventListener("click", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>("[data-sym]");
  if (row?.dataset.sym) sendWs({ type: "select", symbol: row.dataset.sym });
});

// Footer tabs & top MT5 button
function setFooterTab(tab: typeof activeTab): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>(".ftab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  if (snap) renderFooterStrip(snap);
}
document.querySelector("#footerTabs")!.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".ftab");
  if (btn?.dataset.tab) setFooterTab(btn.dataset.tab as typeof activeTab);
});
document.querySelector("#navMt5")!.addEventListener("click", () => {
  setFooterTab("mt5");
  document.querySelector("#footerPanel")?.scrollIntoView({ behavior: "smooth" });
});
document.querySelector("#navScalp")!.addEventListener("click", () => {
  setFooterTab("position");
});

document.querySelector("#pauseBtn")!.addEventListener("click", () => {
  if (snap) sendWs({ type: "pause", paused: !snap.paused });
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
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").then((reg) => void reg.update().catch(() => undefined)).catch(() => undefined);
  });
}

function connect(): void {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(String(event.data)) as { type?: string; payload?: ScalperSnapshot };
      if (msg.type === "state" && msg.payload) renderSnapshot(msg.payload);
    } catch { /* ignore */ }
  };
  ws.onclose = () => window.setTimeout(connect, 2000);
}
connect();

void fetch("/api/snapshot").then((r) => r.json()).then((d: ScalperSnapshot) => renderSnapshot(d)).catch(() => undefined);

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
