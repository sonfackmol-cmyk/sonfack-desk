import { MarketFeed, type OhlcvCandle } from "./market.ts";
import { pickCachedCandles, rankCandlePriority, type CandleSeries } from "./candleCoverage.ts";
import { hostCooling } from "./http.ts";
import { StateStore, defaultState, type PersistenceStatus } from "./persist.ts";
import { runScout, type ScoutReport } from "./agents/scout.ts";
import { runRug, type RugReport } from "./agents/rug.ts";
import { runWhale, type WhaleReport } from "./agents/whale.ts";
import { runShill, type ShillReport } from "./agents/shill.ts";
import { runSignal, type MultiTimeframeSignalReport } from "./agents/signal.ts";
import { DEFAULT_RISK_CONFIG, runRisk, type RiskAssessment } from "./agents/risk.ts";
import { runChief, type ChiefDecision } from "./agents/chief.ts";
import { runSniperPaperBuy } from "./agents/sniper.ts";
import { DEFAULT_EXIT_CONFIG, evaluateExit } from "./agents/exit.ts";
import { JournalAgent } from "./agents/journal.ts";
import type {
  AgentId,
  BookLevel,
  Candidate,
  CheckStatus,
  ChiefDecisionState,
  CoreAgentId,
  DeskEvent,
  DeskSnapshot,
  Flight,
  FlowRecord,
  GrokClosedTrade,
  LogLine,
  MarketTrade,
  Position,
  PersistedState,
  Phase,
  PreflightCheck,
  Tag,
  TradeRecord,
} from "./types.ts";
import { dexExtras, dexPairByAddress, dexPairFresh, dexPairsByToken } from "./grok.ts";
import { checkBuyPrice } from "./buyGuard.ts";
import {
  PRICE_CONFIRMED_MAX_AGE_MS,
  candlesDisagreeWithDex,
  checkTick,
  samePair,
  type PriceRef,
} from "./priceGuard.ts";

const START_EQUITY = 100;
const TICK_MS = 500;
const PRICE_POLL_MS = 3500;
const TRADE_POLL_MS = 7000;
const POST_LOSS_COOLDOWN_MS = 60_000;

export const MANUAL_RULES = [
  "Mode: GROK MANUEL — Grok Bot trade lui-même",
  "02 / Grok Bot choisit ses entrées et sorties via sa propre stratégie; le moteur automatique n'ouvre aucune position",
  "03 / Sécurité par trade : stop / take-profit / trailing fixés par Grok Bot, vérifiés à chaque tick de prix",
];

export const RULES = [
  "01 / SMC Pipeline: Sweep → Reclaim → Bullish MSS → Displacement → FVG → Retest → Volume Confirm (closed candles)",
  "02 / Risk & Capital: 0.25%–0.5% risk/trade (cost-inclusive sizing), 2% max daily loss, max 1 position, 3-loss halt, no leverage/martingale",
  "03 / 100-pt CHIEF score (>=85) + mandatory RUG & RISK vetoes; EXIT A-F (structural SL, TP1/TP2, bearish MSS, trail, 45m time, emergency)",
];

const AGENTS: AgentId[] = [
  "TOKEN",
  "SCOUT",
  "RISK",
  "CHIEF",
  "RUG",
  "WAIT",
  "EXIT",
  "SHILL",
  "SIGNAL",
  "JOURNAL",
  "WHALE",
  "SNIPER",
  "DISPATCH",
];

function uid(prefix: string): string {
  return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

function utcDateKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export class DeskEngine {
  private state!: PersistedState;
  private market = new MarketFeed();
  private journal = new JournalAgent();
  private phase: Phase = "idle";
  private phaseAt = Date.now();
  private chiefState: ChiefDecisionState = "WAITING";
  private candidate: Candidate | null = null;
  private prices: number[] = [];
  private lastPrice = 0;
  private openPrice = 0;
  private soldIndex: number | null = null;
  private checks: PreflightCheck[] = [];
  private flights: Flight[] = AGENTS.map((agent) => ({ agent, mode: "desk", x: 0.5, y: 0.86, effect: null }));
  private vetoStamp = false;
  private particles = false;
  private hudFlash = false;
  private soldMarker = false;
  private asks: BookLevel[] = [];
  private bids: BookLevel[] = [];
  private marketTrades: MarketTrade[] = [];
  private tickTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private pricePollAt = 0;
  /** Last DexScreener price validated for a pair (price guard reference). */
  private dexRef: PriceRef | null = null;
  /** Pair that this.lastPrice belongs to, and when it was last confirmed by a validated source. */
  private lastPricePair = "";
  private lastPriceConfirmedAt = 0;
  private guardRejects = 0;
  private tradePollAt = 0;
  private ohlcvPollAt = 0;
  private listeners = new Set<(snap: DeskSnapshot) => void>();
  private forceCheck = false;
  private dirty = false;
  private lastBroadcast = 0;
  private busy = false;
  private riskReady = false;
  private lastFeedLog = "";
  private chartCandles: OhlcvCandle[] = [];
  private chartCandlesPair = "";
  private chartHistoryPair = "";
  private tradesSource = "";
  private reservePollAt = 0;
  private reserves: { base: number; quote: number; quoteUsd?: number; solUsd: number; source: string } | null = null;
  private reservesPair = "";
  private store = new StateStore();
  private changeSaveTimer: NodeJS.Timeout | null = null;
  private saving = false;
  private resaveRequested = false;
  private shuttingDown = false;

  // Latest structured reports from the 10 specialized agents
  private lastScout: ScoutReport | null = null;
  private lastRug: RugReport | null = null;
  private lastWhale: WhaleReport | null = null;
  private lastShill: ShillReport | null = null;
  private lastSignal: MultiTimeframeSignalReport | null = null;
  private lastRisk: RiskAssessment | null = null;
  private lastChief: ChiefDecision | null = null;
  private executedIds = new Set<string>();

  async start(): Promise<void> {
    // Load persisted state BEFORE any trading starts (Postgres when DATABASE_URL is set, else local file).
    const saved = await this.store.load();
    this.state = saved ?? defaultState();
    this.initRiskFields();
    this.applyOneShotMigrations();
    await this.applyGrokManualMigration();
    this.applyRoboBadTickCorrection();
    if (saved) {
      console.log(
        "[persist] Restored state from " +
          this.store.backend +
          ": cash $" +
          this.state.cash.toFixed(2) +
          ", position " +
          (this.state.position ? this.state.position.symbol : "none") +
          ", trades " +
          this.state.trades.length,
      );
    } else {
      console.log("[persist] No saved state in " + this.store.backend + "; starting fresh $100 wallet.");
    }
    this.state.paused = false;

    if (this.state.position && !this.state.position.pairAddress) {
      this.state.position.pairAddress = this.state.position.address;
      this.state.position.dexId = this.state.position.dexId || "solana";
    }
    if (this.state.position) {
      // Handoff restored position (including any open position from the old strategy) to EXIT A-F
      if (!this.state.position.strategy) {
        this.state.position.strategy = "legacy-handoff";
      }
      const restoredManual = this.state.position.strategy === "grok-manual";
      this.candidate = {
        symbol: this.state.position.symbol,
        name: this.state.position.name,
        address: this.state.position.address,
        pairAddress: this.state.position.pairAddress,
        dexId: this.state.position.dexId,
        priceUsd: this.state.position.entryPrice,
        liquidityUsd: this.state.position.initialLiquidityUsd ?? 0,
        volumeH1: 0,
        volumeH24: 0,
        priceChangeH24: 0,
        priceChangeM5: 0,
        mintAuthority: null,
        freezeAuthority: null,
        authorityKnown: false,
        top10Pct: 0,
        top10Known: false,
        mixerCluster: false,
        clusterKnown: false,
        riskSource: "restored",
        source: "dexscreener",
        color: "#00E5FF",
        updatedAt: Date.now(),
      };
      this.lastPrice = this.state.position.entryPrice;
      this.lastPricePair = this.state.position.pairAddress;
      this.lastPriceConfirmedAt = 0;
      this.openPrice = this.state.position.entryPrice;
      this.prices = [this.lastPrice];
      this.phase = this.state.position.halved ? "trail" : "hold";
      this.chiefState = "POSITION_MANAGEMENT";
      this.phaseAt = Date.now();
      this.armMonitorFlights();
      this.log(
        "CHIEF",
        "Restored open " +
          this.state.position.symbol +
          (restoredManual
            ? " Grok manual paper position. Safety stop/TP/trail active. Waiting for live price."
            : " paper position under PUMPYEAR EXIT A-F rules. Waiting for live price."),
      );
      this.recordAgentTask("CHIEF", this.state.position.symbol, "POSITION_MANAGEMENT", "Restored open position", 100, 1);
      void this.hydrateActiveChart();
    } else {
      this.chiefState = "WAITING";
      this.log("CHIEF", "PUMPYEAR 10-agent SMC engine online. Paper mode on live Solana feeds.");
      this.log("SCOUT", "Live Solana market discovery started (DexScreener + GeckoTerminal + RPC).");
      this.recordAgentTask("CHIEF", "SYSTEM", "WAITING", "System initialized", 100, 1);
    }

    await this.market.refreshUniverse(true);
    this.market.startPriceSampler();
    this.market.startCandleWarmer();
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    // Periodic save (~5s) so slow-moving fields (peak/trail price, logs) are persisted too.
    this.saveTimer = setInterval(() => {
      void this.flush();
    }, 5000);
    this.broadcast(true);
  }

  private initRiskFields(): void {
    const today = utcDateKey();
    const eq = this.equity();
    if (this.state.dailyDate !== today) {
      this.state.dailyDate = today;
      this.state.dailyStartEquity = eq;
      this.state.dailyRealizedPnl = 0;
      this.state.consecutiveLosses = 0;
      this.state.emergencyMode = false;
    }
    if (typeof this.state.realizedPnl !== "number") this.state.realizedPnl = 0;
    if (typeof this.state.totalFeesUsd !== "number") this.state.totalFeesUsd = 0;
    if (typeof this.state.dailyStartEquity !== "number" || !(this.state.dailyStartEquity > 0)) {
      this.state.dailyStartEquity = eq;
    }
    if (typeof this.state.dailyRealizedPnl !== "number") this.state.dailyRealizedPnl = 0;
    if (typeof this.state.consecutiveLosses !== "number") this.state.consecutiveLosses = 0;
    if (typeof this.state.peakEquity !== "number" || this.state.peakEquity < eq) this.state.peakEquity = eq;
    if (typeof this.state.maxDrawdownPct !== "number") this.state.maxDrawdownPct = 0;
    if (typeof this.state.emergencyMode !== "boolean") this.state.emergencyMode = false;
    if (typeof this.state.cooldownUntil !== "number") this.state.cooldownUntil = 0;
    this.executedIds = new Set(this.state.executedIds ?? []);
  }

  /** Owner-approved 2026-12-22: reset today's daily-loss counter after the legacy position
   *  (old strategy) was closed at -2.61% and tripped the 2% daily emergency halt.
   *  Runs exactly once: the flag is persisted with the state. Wallet, positions,
   *  trade history and journal are left untouched. */
  private applyOneShotMigrations(): void {
    const m = { ...(this.state.migrations ?? {}) };
    if (!m.resetDaily20261222) {
      const eq = this.equity();
      this.state.dailyDate = utcDateKey();
      this.state.dailyStartEquity = eq;
      this.state.dailyRealizedPnl = 0;
      this.state.consecutiveLosses = 0;
      this.state.emergencyMode = false;
      m.resetDaily20261222 = true;
      this.state.migrations = m;
      this.dirty = true;
      this.log("RISK", "Daily loss counter reset (one-time, owner request). New daily base $" + eq.toFixed(2) + "; emergency halt cleared.");
      console.log("[migration] resetDaily20261222 applied; daily base", eq.toFixed(4));
    } else {
      this.state.migrations = m;
    }
    // Owner request 2026-12-22 23:24: fresh $100 demo wallet for the new PUMPYEAR strategy.
    // Runs exactly once (persisted flag). Old history is archived, not deleted.
    if (!m.freshWallet100_20261222) {
      const now = Date.now();
      const openPos = this.state.position;
      const archive = { ...(this.state.archive ?? {}) };
      archive.preReset20261222 = {
        archivedAt: now,
        cash: this.state.cash,
        equity: this.equity(),
        position: openPos ?? null,
        trades: this.state.trades,
        events: this.state.events,
        flows: this.state.flows,
        tags: this.state.tags,
        entries: this.state.entries,
        exits: this.state.exits,
        realizedPnl: this.state.realizedPnl ?? 0,
        totalFeesUsd: this.state.totalFeesUsd ?? 0,
        dailyStartEquity: this.state.dailyStartEquity,
        dailyRealizedPnl: this.state.dailyRealizedPnl ?? 0,
        consecutiveLosses: this.state.consecutiveLosses ?? 0,
        peakEquity: this.state.peakEquity,
        maxDrawdownPct: this.state.maxDrawdownPct ?? 0,
        emergencyMode: Boolean(this.state.emergencyMode),
      };
      this.state.archive = archive;
      if (openPos) {
        this.log(
          "CHIEF",
          "Fresh start: open " + openPos.symbol + " paper position cleared without a sale (archived in preReset20261222).",
        );
      }
      this.state.position = null;
      this.state.cash = START_EQUITY;
      this.state.trades = [];
      this.state.events = [];
      this.state.tags = [];
      this.state.flows = [
        { ts: now, kind: "SEED", symbol: "USD", amountUsd: START_EQUITY, equity: START_EQUITY, note: "Demo account funded at $100.00" },
      ];
      this.state.entries = 0;
      this.state.exits = 0;
      this.state.realizedPnl = 0;
      this.state.totalFeesUsd = 0;
      this.state.peakEquity = START_EQUITY;
      this.state.maxDrawdownPct = 0;
      this.state.dailyDate = utcDateKey(now);
      this.state.dailyStartEquity = START_EQUITY;
      this.state.dailyRealizedPnl = 0;
      this.state.consecutiveLosses = 0;
      this.state.emergencyMode = false;
      this.state.cooldownUntil = 0;
      m.freshWallet100_20261222 = true;
      // Make sure the earlier daily-counter reset never re-applies after this fresh start.
      m.resetDaily20261222 = true;
      this.state.migrations = m;
      this.dirty = true;
      this.log("CHIEF", "Nouveau portefeuille démo : 100 $ (demande du propriétaire)");
      this.log("JOURNAL", "Nouveau portefeuille démo : 100 $ (demande du propriétaire). Historique précédent archivé.");
      console.log("[migration] freshWallet100_20261222 applied; cash", this.state.cash, "cleared position:", openPos ? openPos.symbol : "none");
    }
  }

  private rollDailyWindowIfNeeded(): void {
    const today = utcDateKey();
    if (this.state.dailyDate !== today) {
      const eq = this.equity();
      this.state.dailyDate = today;
      this.state.dailyStartEquity = eq;
      this.state.dailyRealizedPnl = 0;
      this.state.consecutiveLosses = 0;
      this.state.emergencyMode = false;
      this.log("RISK", "New UTC day " + today + ": daily loss counter reset (base $" + eq.toFixed(2) + ").");
      this.dirty = true;
    }
    const eq = this.equity();
    if (eq > (this.state.peakEquity ?? eq)) this.state.peakEquity = eq;
    const peak = Math.max(1, this.state.peakEquity ?? START_EQUITY);
    const dd = Math.max(0, ((peak - eq) / peak) * 100);
    if (dd > (this.state.maxDrawdownPct ?? 0)) this.state.maxDrawdownPct = dd;
  }

  private recordAgentTask(
    agent: CoreAgentId,
    token: string,
    state: "IDLE" | "ANALYZING" | "REPORTING" | "WAITING" | "ERROR" | "TASK_ASSIGNED" | "POSITION_MANAGEMENT",
    result: string,
    confidence: number,
    processingMs: number,
    error: string | null = null,
  ): void {
    const mappedState = state === "POSITION_MANAGEMENT" ? "ANALYZING" : state;
    this.journal.recordTask({
      agent,
      taskId: uid(agent.toLowerCase()),
      token,
      market: this.candidate?.dexId ?? "solana",
      state: mappedState,
      result,
      confidence,
      processingMs,
      ts: Date.now(),
      error,
    });
  }

  onUpdate(listener: (snap: DeskSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): DeskSnapshot {
    const equity = this.equity();
    const netPnl = equity - START_EQUITY;
    const price = this.lastPrice || this.candidate?.priceUsd || 0;
    const pos = this.state.position;
    const changePct =
      this.candidate && this.candidate.priceChangeM5
        ? this.candidate.priceChangeM5
        : this.openPrice > 0
          ? ((price - this.openPrice) / this.openPrice) * 100
          : 0;
    const trend: "up" | "down" =
      this.prices.length > 2 ? (this.prices[this.prices.length - 1] >= this.prices[0] ? "up" : "down") : "up";
    const feed = this.market.feedStatus();
    return {
      serverTime: Date.now(),
      startedAt: this.state.startedAt,
      paused: this.state.paused,
      live: true,
      marketSource: this.market.source,
      feed,
      wallet: {
        equity: roundMoney(equity),
        cash: roundMoney(this.state.cash),
        netPnl: roundMoney(netPnl),
        roi: roundMoney((netPnl / START_EQUITY) * 100),
        multiple: Math.round((equity / START_EQUITY) * 100) / 100,
        startEquity: START_EQUITY,
      },
      session: {
        scanned: this.state.scanned,
        vetoes: this.state.vetoes,
        entries: this.state.entries,
        exits: this.state.exits,
      },
      active: this.candidate
        ? {
            symbol: this.candidate.symbol,
            name: this.candidate.name,
            address: this.candidate.address,
            pairAddress: this.candidate.pairAddress,
            price,
            changePct,
            liquidityUsd: this.candidate.liquidityUsd,
            volumeH24: this.candidate.volumeH24,
            color: this.candidate.color,
            source: this.candidate.source,
          }
        : null,
      preflight: {
        visible: this.phase === "preflight" || this.phase === "veto" || this.phase === "approve",
        failed: this.phase === "veto",
        spinning: this.phase === "preflight",
        checks: this.checks,
      },
      checklist: this.checklist(),
      position: pos
        ? {
            symbol: pos.symbol,
            entryPrice: pos.entryPrice,
            price,
            qty: pos.qty,
            remainingQty: pos.remainingQty,
            costUsd: pos.costUsd,
            pnlPct: pos.entryPrice > 0 ? ((price - pos.entryPrice) / pos.entryPrice) * 100 : 0,
            pnlUsd: pos.remainingQty * price - pos.remainingCostUsd,
            stopPrice: pos.stopPrice,
            halfPrice: pos.halfPrice,
            halved: pos.halved,
            trailPrice: pos.trailPrice,
            peakPrice: pos.peakPrice,
            stopWatch: true,
          }
        : null,
      chart: {
        symbol: this.candidate?.symbol ?? "SOL",
        prices: this.prices.slice(-160),
        candles:
          this.chartCandlesPair && this.chartCandlesPair === this.candidate?.pairAddress
            ? this.chartCandles.map((c) => ({ ...c }))
            : [],
        trend,
        markers: {
          entryIndex: pos ? pos.entryIndex : null,
          soldIndex: this.soldIndex,
          stopPrice: pos ? pos.stopPrice : null,
          halfPrice: pos && !pos.halved ? pos.halfPrice : null,
          trailPrice: pos ? pos.trailPrice : null,
          stopWatch: Boolean(pos),
        },
      },
      scene: {
        phase: this.phase,
        flights: this.flights,
        vetoStamp: this.vetoStamp,
        particles: this.particles,
        hudFlash: this.hudFlash,
        soldMarker: this.soldMarker,
      },
      orderbook: {
        asks: this.asks,
        bids: this.bids,
        liquidityUsd: this.candidate?.liquidityUsd ?? 0,
        trades: this.marketTrades.slice(0, 16),
      },
      tags: this.state.tags.slice(0, 24),
      logs: this.state.logs.slice(-80),
      positions: pos
        ? [
            {
              symbol: pos.symbol,
              entryPrice: pos.entryPrice,
              price,
              remainingQty: pos.remainingQty,
              pnlPct: pos.entryPrice > 0 ? ((price - pos.entryPrice) / pos.entryPrice) * 100 : 0,
              pnlUsd: pos.remainingQty * price - pos.remainingCostUsd,
              stopPrice: pos.stopPrice,
              trailPrice: pos.trailPrice,
              halved: pos.halved,
            },
          ]
        : [],
      trades: this.state.trades.slice(-60).reverse(),
      flows: this.state.flows.slice(-40).reverse(),
      rules: this.isManual() ? MANUAL_RULES : RULES,
    };
  }

  status() {
    const snap = this.snapshot();
    const dailyBase = Math.max(1, this.state.dailyStartEquity ?? START_EQUITY);
    const dailyLossPct = Math.max(0, (dailyBase - snap.wallet.equity) / dailyBase) * 100;
    return {
      name: "Sonfack Desk",
      subtitle: "Advanced",
      live: true,
      paused: snap.paused,
      uptimeMs: Date.now() - snap.startedAt,
      walletEquity: snap.wallet.equity,
      cash: snap.wallet.cash,
      netPnl: snap.wallet.netPnl,
      roi: snap.wallet.roi,
      multiple: snap.wallet.multiple,
      scanned: snap.session.scanned,
      vetoes: snap.session.vetoes,
      activePosition: snap.position,
      activeToken: snap.active,
      marketSource: snap.marketSource,
      feed: snap.feed,
      recentEvents: this.state.events.slice(-12).reverse(),
      rules: this.isManual() ? MANUAL_RULES : RULES,
      mode: this.isManual() ? "manual" : "auto",
      paperTrading: true,
      realMarketData: true,
      persistence: this.persistenceStatus(),
      chiefState: this.chiefState,
      riskMetrics: {
        riskPerTradePct: DEFAULT_RISK_CONFIG.riskPerTradePct * 100,
        maxDailyLossPct: DEFAULT_RISK_CONFIG.maxDailyLossPct * 100,
        dailyLossPct: Math.round(dailyLossPct * 100) / 100,
        maxSimultaneousPositions: DEFAULT_RISK_CONFIG.maxSimultaneousPositions,
        consecutiveLosses: this.state.consecutiveLosses ?? 0,
        maxConsecutiveLosses: DEFAULT_RISK_CONFIG.maxConsecutiveLosses,
        totalFeesUsd: roundMoney(this.state.totalFeesUsd ?? 0),
        emergencyMode: Boolean(this.state.emergencyMode),
        leverage: false,
        martingale: false,
      },
      journalMetrics: this.journal.metrics(
        this.state.trades,
        this.state.totalFeesUsd ?? 0,
        this.state.maxDrawdownPct ?? 0,
      ),
      lastScore: this.lastChief
        ? {
            symbol: this.lastChief.symbol,
            total: this.lastChief.score.total,
            classification: this.lastChief.classification,
            state: this.lastChief.state,
            breakdown: this.lastChief.score,
            explanation: this.lastChief.explanation,
          }
        : null,
      agents: this.journal.latestAgents(),
    };
  }

  eventsSince(since: number): DeskEvent[] {
    return this.state.events.filter((event) => event.ts > since);
  }

  setPaused(paused: boolean): void {
    this.state.paused = paused;
    this.log("CHIEF", paused ? "Desk paused. Live market tape stays on." : "Desk resumed. PUMPYEAR SMC scan loop active.");
    this.dirty = true;
    this.broadcast(true);
  }

  requestCheck(): void {
    this.forceCheck = true;
    this.log("CHIEF", "Manual CHECK requested. 10-agent SMC pipeline armed.");
    this.broadcast(true);
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.rollDailyWindowIfNeeded();
      this.market.setCandlePriorityPairs(this.state.position?.pairAddress ? [this.state.position.pairAddress] : []);
      await this.market.refreshUniverse();
      await this.refreshActiveMarket();
      this.noteFeed();
      if (this.isManual() && this.state.position?.strategy === "grok-manual") this.manageManualSafety();
      if (!this.state.paused) await this.advancePhase();
      this.broadcast(false);
      if (this.dirty) this.scheduleChangeSave();
    } catch (err) {
      this.log("JOURNAL", "Engine tick recovered: " + (err instanceof Error ? err.message : "unknown"));
    } finally {
      this.busy = false;
    }
  }

  private noteFeed(): void {
    const status = this.market.feedStatus().status;
    if (status !== this.lastFeedLog && (this.market.feedStatus().rateLimited || this.market.list().length === 0)) {
      this.lastFeedLog = status;
      this.log("SIGNAL", status);
    }
  }

  private async hydrateActiveChart(): Promise<void> {
    const candidate = this.candidate;
    if (!candidate) return;
    const pair = candidate.pairAddress;
    try {
      let candles = await this.market.loadOhlcvCandles(pair);
      if (candles.length < 36 && !hostCooling("https://api.geckoterminal.com/")) {
        const tradeCandles = await this.market.loadTradeCandles(pair);
        if (tradeCandles.length > candles.length) candles = tradeCandles;
      }
      if (candles.length < 20) {
        const solUsd = this.reservesPair === pair ? this.reserves?.solUsd ?? 0 : 0;
        const rpcCandles = await this.market.loadRpcCandles(pair, candidate.address, solUsd, candidate.priceUsd);
        if (rpcCandles.length > candles.length && candlesDisagreeWithDex(rpcCandles, candidate.priceUsd)) {
          this.noteGuardReject(pair, rpcCandles[rpcCandles.length - 1]?.c ?? 0, "on-chain candles disagree with DexScreener by >25%");
        } else if (rpcCandles.length > candles.length) candles = rpcCandles;
      }
      if (this.candidate?.pairAddress !== pair) return;
      if (candles.length > 0) {
        this.chartCandles = candles.map((c) => ({ ...c }));
        this.chartCandlesPair = pair;
        const history = candles.map((c) => c.c);
        const live = this.lastPrice > 0 ? [this.lastPrice] : [];
        this.prices = [...history, ...live].slice(-240);
        if (!(this.lastPrice > 0) && !candlesDisagreeWithDex(candles, candidate.priceUsd)) {
          this.lastPrice = history[history.length - 1];
          this.lastPricePair = pair;
          this.lastPriceConfirmedAt = 0;
        }
        this.openPrice = history[0];
        this.chartHistoryPair = pair;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "OHLCV unavailable";
      if (message !== this.lastFeedLog) {
        this.lastFeedLog = message;
        this.log("SIGNAL", message);
      }
    }
  }

  private async refreshActiveMarket(): Promise<void> {
    if (!this.candidate) return;
    const now = Date.now();
    if (now - this.pricePollAt >= PRICE_POLL_MS) {
      this.pricePollAt = now;
      const polledPair = this.candidate.pairAddress;
      try {
        const updated = await this.market.refreshPair(this.candidate);
        // The active pair may have changed while we awaited (e.g. a Grok manual buy). Never apply
        // a price fetched for another pair.
        if (!this.candidate || !samePair(polledPair, this.candidate.pairAddress) || (updated.pairAddress && !samePair(updated.pairAddress, polledPair))) {
          if (updated.pairAddress && !samePair(updated.pairAddress, polledPair)) this.noteGuardReject(polledPair, updated.priceUsd, "DexScreener returned pair " + updated.pairAddress);
        } else {
        this.candidate = {
          ...this.candidate,
          ...updated,
          mintAuthority: this.candidate.authorityKnown ? this.candidate.mintAuthority : updated.mintAuthority,
          freezeAuthority: this.candidate.authorityKnown ? this.candidate.freezeAuthority : updated.freezeAuthority,
          authorityKnown: this.candidate.authorityKnown || updated.authorityKnown,
          top10Pct: this.candidate.top10Known ? this.candidate.top10Pct : updated.top10Pct,
          top10Known: this.candidate.top10Known || updated.top10Known,
          mixerCluster: this.candidate.clusterKnown ? this.candidate.mixerCluster : updated.mixerCluster,
          clusterKnown: this.candidate.clusterKnown || updated.clusterKnown,
          riskSource: this.candidate.authorityKnown ? this.candidate.riskSource : updated.riskSource,
        };
        if (updated.priceUsd > 0) {
          this.dexRef = { pair: polledPair, price: updated.priceUsd, at: Date.now() };
          this.applyLivePrice(updated.priceUsd, polledPair, "dexscreener");
        }
        if (this.state.position && !this.state.position.initialLiquidityUsd && updated.liquidityUsd > 0) {
          this.state.position.initialLiquidityUsd = updated.liquidityUsd;
        }
        }
      } catch (err) {
        this.log("SIGNAL", err instanceof Error ? err.message : "Live price refresh failed");
      }
    }
    if (now - this.tradePollAt >= TRADE_POLL_MS) {
      this.tradePollAt = now;
      const tradesPair = this.candidate.pairAddress;
      try {
        const loaded = await this.market.loadPoolTrades(
          this.candidate.pairAddress,
          this.candidate.address,
          this.candidate.priceUsd,
        );
        const trades = loaded.trades;
        // Root cause of the ROBO bad tick: trades fetched for the previous pair arrived after the
        // active pair had switched, and their price overwrote the new pair's live price.
        if (!this.candidate || !samePair(tradesPair, this.candidate.pairAddress)) {
          if (trades.length > 0) this.noteGuardReject(tradesPair, trades[0]?.price ?? 0, "pool trades arrived after active pair changed");
        } else if (trades.length > 0) {
          this.marketTrades = trades;
          this.tradesSource = loaded.source;
          const latest = trades[0];
          if (latest?.price > 0 && now - this.pricePollAt < 1500) this.applyLivePrice(latest.price, tradesPair, "trade:" + loaded.source);
        }
      } catch (err) {
        if (this.marketTrades.length === 0) {
          this.asks = [];
          this.bids = [];
        }
        const message = err instanceof Error ? err.message : "Live trades unavailable";
        if (message !== this.lastFeedLog) {
          this.lastFeedLog = message;
          this.log("SIGNAL", message);
        }
      }
    }
    const historyMissing = this.chartHistoryPair !== this.candidate.pairAddress;
    const refreshDue = now - this.ohlcvPollAt >= 60_000;
    if ((historyMissing || this.prices.length < 8 || refreshDue) && now - this.ohlcvPollAt >= (historyMissing ? 6000 : 12000)) {
      this.ohlcvPollAt = now;
      void this.hydrateActiveChart();
    }
    if (now - this.reservePollAt >= 15_000 || this.reservesPair !== this.candidate.pairAddress) {
      this.reservePollAt = now;
      try {
        const res = await this.market.loadReserves(this.candidate);
        if (res) {
          this.reserves = res;
          this.reservesPair = this.candidate.pairAddress;
        }
      } catch {
        // keep last reserves
      }
    }
    if (this.reservesPair === this.candidate.pairAddress) this.rebuildAmmDepth();
  }

  private noteGuardReject(pair: string, price: number, why: string): void {
    this.guardRejects += 1;
    const msg = "Price guard rejected tick " + price + " for pair " + pair + ": " + why;
    if (msg !== this.lastFeedLog) {
      this.lastFeedLog = msg;
      this.log("SIGNAL", msg);
    }
  }

  private applyLivePrice(price: number, pair = this.candidate?.pairAddress ?? "", source: "dexscreener" | string = "dexscreener"): void {
    if (!(price > 0)) return;
    if (!this.candidate || !samePair(pair, this.candidate.pairAddress)) {
      this.noteGuardReject(pair, price, "price belongs to a pair that is not active");
      return;
    }
    if (source !== "dexscreener") {
      const verdict = checkTick(pair, price, this.dexRef, Date.now());
      if (!verdict.ok) {
        this.noteGuardReject(pair, price, source + " " + (verdict.reason ?? ""));
        return;
      }
    }
    this.lastPrice = price;
    this.lastPricePair = pair;
    this.lastPriceConfirmedAt = Date.now();
    if (this.candidate) this.candidate.priceUsd = price;
    if (this.chartCandlesPair && this.chartCandlesPair === this.candidate?.pairAddress && this.chartCandles.length > 0) {
      const last = this.chartCandles[this.chartCandles.length - 1];
      last.c = price;
      last.h = Math.max(last.h, price);
      last.l = Math.min(last.l, price);
    }
    const prev = this.prices[this.prices.length - 1];
    if (prev !== price) {
      this.prices.push(price);
      if (this.prices.length > 240) {
        this.prices.shift();
        if (this.state.position && this.state.position.entryIndex > 0) this.state.position.entryIndex -= 1;
        if (this.soldIndex != null && this.soldIndex > 0) this.soldIndex -= 1;
      }
    }
  }

  private async advancePhase(): Promise<void> {
    const elapsed = Date.now() - this.phaseAt;
    switch (this.phase) {
      case "idle":
        if (elapsed > 1200 || this.forceCheck) await this.beginScan();
        break;
      case "scout":
        if (elapsed > 1800) await this.beginPreflight();
        break;
      case "preflight":
        this.stepPreflight(elapsed);
        break;
      case "veto":
        if (elapsed > 2600) this.beginCooldown("veto");
        break;
      case "approve":
        if (elapsed > 1400) this.enterPosition();
        break;
      case "entry":
        if (elapsed > 1600) {
          this.setPhase("hold");
          this.chiefState = "POSITION_MANAGEMENT";
          this.armMonitorFlights();
        }
        this.managePosition();
        break;
      case "hold":
      case "trail":
        this.managePosition();
        break;
      case "half":
        if (elapsed > 1500) {
          this.setPhase("trail");
          this.chiefState = "POSITION_MANAGEMENT";
          this.armMonitorFlights();
        }
        this.managePosition();
        break;
      case "exit":
        if (elapsed > 2200) this.beginCooldown("exit");
        break;
      case "cooldown":
        if (elapsed > 1400) {
          if (!this.state.position) this.candidate = null;
          this.setPhase("idle");
          this.chiefState = this.state.emergencyMode ? "EMERGENCY_MODE" : "WAITING";
          this.parkAgents();
        }
        break;
      default:
        break;
    }
  }

  private async beginScan(): Promise<void> {
    this.forceCheck = false;
    if (this.state.position) {
      this.setPhase(this.state.position.halved ? "trail" : "hold");
      this.chiefState = "POSITION_MANAGEMENT";
      return;
    }
    const exclude = new Set([...this.state.stoppedSymbols, ...this.state.recentSymbols.slice(-10)]);
    const picked = this.market.pick(exclude) ?? this.market.pick(new Set(this.state.stoppedSymbols));
    if (!picked) {
      this.log("SCOUT", this.market.feedStatus().status);
      this.setPhase("idle");
      return;
    }
    this.candidate = picked;
    this.riskReady = false;
    this.lastScout = null;
    this.lastRug = null;
    this.lastWhale = null;
    this.lastShill = null;
    this.lastSignal = null;
    this.lastRisk = null;
    this.lastChief = null;
    this.state.scanned += 1;
    this.state.recentSymbols.push(picked.symbol);
    this.state.recentSymbols = this.state.recentSymbols.slice(-40);
    this.openPrice = picked.priceUsd;
    this.lastPrice = picked.priceUsd;
    this.lastPricePair = picked.pairAddress;
    this.lastPriceConfirmedAt = Date.now();
    this.dexRef = { pair: picked.pairAddress, price: picked.priceUsd, at: Date.now() };
    this.soldIndex = null;
    this.soldMarker = false;
    this.vetoStamp = false;
    this.particles = false;
    this.hudFlash = false;
    this.prices = [picked.priceUsd];
    this.marketTrades = [];
    this.asks = [];
    this.bids = [];
    this.chartCandles = [];
    this.chartCandlesPair = "";
    this.chartHistoryPair = "";
    this.ohlcvPollAt = 0;
    this.tradePollAt = 0;
    this.reservePollAt = 0;
    this.checks = [
      { id: "authority", label: "RUG security & sellability", status: "pending" },
      { id: "flow", label: "SIGNAL SMC (Sweep/MSS/FVG)", status: "pending" },
      { id: "liquidity", label: "WHALE & SHILL intelligence", status: "pending" },
      { id: "top10", label: "RISK sizing (0.5% / -2% day)", status: "pending" },
    ];
    this.pushTag(picked.symbol, picked.symbol + " SCAN", "scan");
    this.setPhase("scout");
    this.chiefState = "ANALYZING";

    // Agent 02: SCOUT runs independent market discovery scoring
    const scoutReport = runScout(picked, this.marketTrades.length);
    this.lastScout = scoutReport;
    this.recordAgentTask(
      "SCOUT",
      picked.symbol,
      "REPORTING",
      "Quality " + scoutReport.marketQualityScore + "/100 (" + scoutReport.chiefScore + "/10)",
      scoutReport.marketQualityScore,
      scoutReport.processingMs,
    );

    this.fly("SCOUT", 0.22, 0.28, "radar");
    this.fly("SIGNAL", 0.74, 0.24, "radio");
    this.fly("TOKEN", 0.5, 0.16, "pulse");
    this.log(
      "SCOUT",
      "Discovered " +
        picked.symbol +
        "/SOL on " +
        picked.dexId +
        " · quality " +
        scoutReport.marketQualityScore +
        "/100 (liq $" +
        Math.round(picked.liquidityUsd).toLocaleString() +
        ", vol24h $" +
        Math.round(picked.volumeH24).toLocaleString() +
        ").",
    );
    this.dirty = true;
    void this.hydrateActiveChart();
  }

  private async beginPreflight(): Promise<void> {
    if (!this.candidate) {
      this.setPhase("idle");
      return;
    }
    this.setPhase("preflight");
    this.chiefState = "ANALYZING";
    this.hudFlash = false;
    this.checks = this.checks.map((check, i) => ({ ...check, status: i === 0 ? "run" : "pending" }));
    this.fly("RUG", 0.34, 0.34, "shield");
    this.fly("WHALE", 0.64, 0.36, "cluster");
    this.fly("SHILL", 0.8, 0.42, "megaphone");
    this.fly("SIGNAL", 0.74, 0.24, "radio");
    this.fly("RISK", 0.5, 0.22, "scan");
    this.fly("CHIEF", 0.18, 0.2, "dispatch");

    // Fetch real on-chain risk + OHLCV candles + pool trades concurrently
    const [enriched] = await Promise.all([
      this.market.loadRisk(this.candidate),
      this.chartCandlesPair !== this.candidate.pairAddress ? this.hydrateActiveChart() : Promise.resolve(),
    ]);
    if (!this.candidate || this.candidate.pairAddress !== enriched.pairAddress) return;
    this.candidate = enriched;

    // Run independent specialized agents: RUG, WHALE, SHILL, SIGNAL, RISK, CHIEF
    const trades = this.marketTrades;
    const candles = this.chartCandlesPair === enriched.pairAddress ? this.chartCandles : [];
    const livePx = this.lastPrice > 0 ? this.lastPrice : enriched.priceUsd;

    // Agent 04: WHALE
    const whale = runWhale(enriched, trades);
    this.lastWhale = whale;
    this.recordAgentTask("WHALE", enriched.symbol, "REPORTING", whale.summary, whale.confidence, whale.processingMs);
    this.log("WHALE", enriched.symbol + " " + whale.summary);

    // Agent 08: SHILL
    const shill = runShill(enriched, trades);
    this.lastShill = shill;
    this.recordAgentTask("SHILL", enriched.symbol, "REPORTING", shill.summary, shill.confidence, shill.processingMs);
    this.log("SHILL", enriched.symbol + " " + shill.summary);

    // Agent 09: SIGNAL (Multi-timeframe SMC on closed candles)
    const signal = runSignal(enriched.symbol, candles, livePx, trades, enriched.liquidityUsd);
    this.lastSignal = signal;
    this.recordAgentTask(
      "SIGNAL",
      enriched.symbol,
      "REPORTING",
      signal.primary.state + ": " + signal.primary.summary,
      signal.primary.technicalConfidence,
      signal.processingMs,
    );
    this.log("SIGNAL", enriched.symbol + " [" + signal.primary.state + "] " + signal.primary.summary);

    // Agent 03: RUG (Independent security veto)
    const preliminaryNotional = Math.min(20, this.state.cash * 0.25);
    const rug = runRug(enriched, preliminaryNotional);
    this.lastRug = rug;
    this.recordAgentTask(
      "RUG",
      enriched.symbol,
      "REPORTING",
      rug.classification + (rug.vetoReason ? ": " + rug.vetoReason : " approved"),
      rug.confidence,
      rug.processingMs,
    );
    this.log(
      "RUG",
      enriched.symbol +
        " " +
        rug.classification +
        (rug.vetoReason ? " — BLOCK: " + rug.vetoReason : " — sellability & on-chain checks passed."),
    );

    // Agent 06: RISK (Independent financial guardian)
    const stopPx = signal.primary.invalidation ?? livePx * 0.94;
    const targetPx = signal.primary.targetPrice ?? livePx * 1.15;
    const risk = runRisk({
      candidate: enriched,
      entryPrice: livePx,
      stopPrice: stopPx,
      targetPrice: targetPx,
      equityUsd: this.equity(),
      cashUsd: this.state.cash,
      openPosition: this.state.position,
      dailyStartEquityUsd: this.state.dailyStartEquity ?? START_EQUITY,
      dailyRealizedPnlUsd: this.state.dailyRealizedPnl ?? 0,
      consecutiveLosses: this.state.consecutiveLosses ?? 0,
      emergencyMode: Boolean(this.state.emergencyMode),
      cooldownUntil: this.state.cooldownUntil ?? 0,
      ignoreDailyLossLimit: this.isManual(),
    });
    this.lastRisk = risk;
    if (this.isManual()) {
      const dBase = Math.max(1, this.state.dailyStartEquity ?? START_EQUITY);
      const dLoss = (Math.max(0, dBase - this.equity()) / dBase) * 100;
      if (dLoss >= DEFAULT_RISK_CONFIG.maxDailyLossPct * 100) {
        this.log("RISK", "Daily loss " + dLoss.toFixed(2) + "% is above 2%, but the daily max-loss limit is disabled in GROK MANUEL mode (owner request): not blocking.");
      }
    }
    this.recordAgentTask(
      "RISK",
      enriched.symbol,
      "REPORTING",
      risk.approved ? "APPROVED $" + risk.positionSizeUsd.toFixed(2) : risk.vetoReason ?? "RISK_REJECTED",
      95,
      risk.processingMs,
    );
    this.log(
      "RISK",
      risk.approved
        ? "RISK_APPROVED " +
            enriched.symbol +
            ": size $" +
            risk.positionSizeUsd.toFixed(2) +
            " (risk $" +
            risk.permittedDollarRiskUsd.toFixed(2) +
            ", eff stop " +
            (risk.effectiveStopDistancePct * 100).toFixed(1) +
            "%)."
        : enriched.symbol + " " + (risk.vetoReason ?? "RISK_REJECTED"),
    );

    // Agent 01: CHIEF (100-point opportunity scorer & central commander)
    const scout = this.lastScout ?? runScout(enriched, trades.length);
    const dataFresh = Date.now() - (this.market.feedStatus().lastRealTickAt ?? enriched.updatedAt) < 45_000;
    const chief = runChief({
      candidate: enriched,
      scout,
      rug,
      whale,
      shill,
      signal,
      risk,
      dataFresh,
      emergencyMode: Boolean(this.state.emergencyMode),
    });
    this.lastChief = chief;
    this.chiefState = chief.state;
    this.recordAgentTask("CHIEF", enriched.symbol, "REPORTING", chief.explanation, chief.score.total, chief.processingMs);

    this.riskReady = true;
  }

  private stepPreflight(elapsed: number): void {
    const c = this.candidate;
    if (!c) {
      this.setPhase("idle");
      return;
    }
    if (!this.riskReady) {
      this.checks[0].status = "run";
      return;
    }

    const rug = this.lastRug;
    const signal = this.lastSignal;
    const whale = this.lastWhale;
    const shill = this.lastShill;
    const risk = this.lastRisk;
    const chief = this.lastChief;

    if (elapsed > 700 && this.checks[0].status === "run") {
      this.checks[0].status = rug?.approved ? "pass" : "fail";
      this.checks[1].status = "run";
    }
    if (elapsed > 1400 && this.checks[1].status === "run") {
      this.checks[1].status = signal?.primary.state === "BULLISH_SETUP" ? "pass" : "fail";
      this.checks[2].status = "run";
    }
    if (elapsed > 2100 && this.checks[2].status === "run") {
      this.checks[2].status = (whale?.chiefScore ?? 0) >= 4 && (shill?.manipulationRisk ?? 100) < 65 ? "pass" : "fail";
      this.checks[3].status = "run";
    }
    if (elapsed > 2800 && this.checks[3].status === "run") {
      this.checks[3].status = risk?.approved ? "pass" : "fail";
    }
    if (elapsed < 3200 || !chief) return;

    if (this.isManual() && chief.authorized) {
      this.rejectCandidate("Mode GROK MANUEL — Grok Bot trade lui-même; automatic entry skipped (" + chief.explanation + ")", false);
      return;
    }

    if (!chief.authorized) {
      const isVeto = !rug?.approved || !risk?.approved;
      this.rejectCandidate(chief.explanation, isVeto);
      return;
    }

    this.setPhase("approve");
    this.chiefState = "BUY_AUTHORIZED";
    this.fly("CHIEF", 0.24, 0.2, "dispatch");
    this.fly("SNIPER", 0.56, 0.34, "crosshair");
    this.log("CHIEF", chief.explanation);
    this.log("SNIPER", "Authorization verified (CHIEF+RUG+RISK+SIGNAL). Preparing paper entry on " + c.symbol + ".");
  }

  private rejectCandidate(reason: string, countAsVeto: boolean): void {
    const c = this.candidate;
    if (!c) return;
    this.setPhase("veto");
    this.vetoStamp = countAsVeto;
    this.hudFlash = countAsVeto;
    if (countAsVeto) {
      this.state.vetoes += 1;
      this.pushTag(c.symbol, c.symbol + " BLOCKED", "blocked");
    }
    this.fly("RISK", 0.52, 0.36, "veto");
    this.fly("RUG", 0.34, 0.38, "block");
    this.fly("JOURNAL", 0.84, 0.72, "log");
    this.log("CHIEF", (countAsVeto ? "VETO " : "WAIT ") + c.symbol + ": " + reason);
    this.log("JOURNAL", "Decision archived for " + c.symbol + " (score " + (this.lastChief?.score.total ?? 0) + "/100).");
    this.recordAgentTask("JOURNAL", c.symbol, "REPORTING", "Archived rejection: " + reason, 100, 1);

    if (countAsVeto) {
      this.state.trades.push({
        id: uid("veto"),
        ts: Date.now(),
        symbol: c.symbol,
        side: "VETO",
        price: this.lastPrice,
        sizeUsd: 0,
        qty: 0,
        pnlUsd: 0,
        reason,
      });
      this.emitEvent("veto", c.symbol, "Veto on " + c.symbol + ": " + reason);
    }
    this.dirty = true;
  }

  private enterPosition(): void {
    if (this.isManual()) {
      this.rejectCandidate("Mode GROK MANUEL — automatic entry disabled", false);
      return;
    }
    const c = this.candidate;
    if (!c || !this.lastChief || !this.lastRug || !this.lastRisk || !this.lastSignal) {
      this.setPhase("idle");
      return;
    }
    if (this.state.stoppedSymbols.includes(c.symbol) || this.state.stoppedSymbols.includes(c.address)) {
      this.rejectCandidate("Symbol on post-stop blocklist (no revenge entries)", true);
      return;
    }

    const res = runSniperPaperBuy({
      candidate: c,
      livePrice: this.lastPrice,
      chief: this.lastChief,
      rug: this.lastRug,
      risk: this.lastRisk,
      signal: this.lastSignal,
      cashUsd: this.state.cash,
      openPosition: this.state.position,
      executedIds: this.executedIds,
      entryIndex: Math.max(0, this.prices.length - 1),
    });

    this.recordAgentTask(
      "SNIPER",
      c.symbol,
      res.executed ? "REPORTING" : "ERROR",
      res.reason,
      res.executed ? 100 : 0,
      res.latencyMs,
      res.executed ? null : res.reason,
    );

    if (!res.executed || !res.position) {
      this.rejectCandidate("SNIPER blocked: " + res.reason, true);
      return;
    }

    const pos = res.position;
    this.executedIds.add(res.executionId);
    this.state.executedIds = [...this.executedIds].slice(-200);
    this.state.cash = roundMoney(this.state.cash - pos.costUsd);
    this.state.totalFeesUsd = (this.state.totalFeesUsd ?? 0) + res.feeUsd;
    this.state.entries += 1;
    this.state.position = pos;

    this.setPhase("entry");
    this.chiefState = "POSITION_OPEN";
    this.pushTag(c.symbol, c.symbol + " LONG", "entry");
    this.fly("SNIPER", 0.56, 0.42, "entry");
    this.fly("EXIT", 0.68, 0.52, "stopwatch");
    this.fly("JOURNAL", 0.84, 0.72, "log");
    this.log("SNIPER", res.reason);
    this.log(
      "EXIT",
      "EXIT A-F armed on " +
        c.symbol +
        ": SL " +
        this.fmtPrice(pos.stopPrice) +
        " · TP1 " +
        this.fmtPrice(pos.halfPrice) +
        " · TP2 " +
        this.fmtPrice(pos.targetPrice ?? pos.halfPrice) +
        ".",
    );
    this.log("JOURNAL", "Recorded paper entry " + res.executionId + " on " + c.symbol + ".");
    this.state.trades.push({
      id: uid("buy"),
      ts: Date.now(),
      symbol: c.symbol,
      side: "BUY",
      price: pos.entryPrice,
      sizeUsd: pos.costUsd,
      qty: pos.qty,
      pnlUsd: 0,
      reason: "PUMPYEAR SMC paper entry (score " + this.lastChief.score.total + "/100)",
      executionId: res.executionId,
      feesUsd: res.feeUsd,
      slippagePct: res.slippagePct + res.priceImpactPct,
    });
    this.pushFlow("BUY", c.symbol, -pos.costUsd, "SMC paper entry " + c.symbol);
    this.emitEvent(
      "entry",
      c.symbol,
      "Paper entry " + c.symbol + " $" + pos.costUsd.toFixed(2) + " @ " + this.fmtPrice(pos.entryPrice),
    );
    this.dirty = true;
  }

  private managePosition(): void {
    const pos = this.state.position;
    if (!pos || !(this.lastPrice > 0)) return;
    // Manual positions are only exited by Grok or by their own safety stop/TP/trail.
    if (pos.strategy === "grok-manual" || this.isManual()) {
      this.manageManualSafety();
      return;
    }

    const candles = this.chartCandlesPair === pos.pairAddress ? this.chartCandles : [];
    const smc =
      candles.length >= 10
        ? runSignal(pos.symbol, candles, this.lastPrice, this.marketTrades, this.candidate?.liquidityUsd ?? 0).primary
        : null;

    const action = evaluateExit({
      position: pos,
      livePrice: this.lastPrice,
      candidate: this.candidate,
      smc,
      equityUsd: this.equity(),
      dailyStartEquityUsd: this.state.dailyStartEquity ?? START_EQUITY,
      cfg: DEFAULT_EXIT_CONFIG,
    });

    if (action.kind === "HOLD") {
      pos.peakPrice = action.updatedPeakPrice;
      pos.trailPrice = action.updatedTrailPrice;
      this.recordAgentTask(
        "EXIT",
        pos.symbol,
        "ANALYZING",
        "Monitoring SL " + this.fmtPrice(pos.stopPrice) + (pos.trailPrice ? " / Trail " + this.fmtPrice(pos.trailPrice) : ""),
        90,
        1,
      );
      return;
    }

    if (action.kind === "PARTIAL_TP") {
      const sellQty = pos.remainingQty * action.fraction;
      const grossProceeds = sellQty * action.fillPrice;
      const netProceeds = Math.max(0, grossProceeds - action.feeUsd);
      const costPart = pos.remainingCostUsd * action.fraction;
      const pnl = netProceeds - costPart;

      pos.halved = true;
      pos.remainingQty -= sellQty;
      pos.remainingCostUsd -= costPart;
      pos.peakPrice = action.updatedPeakPrice;
      pos.trailPrice = action.updatedTrailPrice;
      this.state.cash = roundMoney(this.state.cash + netProceeds);
      this.state.realizedPnl = roundMoney((this.state.realizedPnl ?? 0) + pnl);
      this.state.dailyRealizedPnl = roundMoney((this.state.dailyRealizedPnl ?? 0) + pnl);
      this.state.totalFeesUsd = (this.state.totalFeesUsd ?? 0) + action.feeUsd;
      if (pnl > 0) this.state.consecutiveLosses = 0;

      this.particles = true;
      this.setPhase("half");
      this.chiefState = "POSITION_MANAGEMENT";
      this.fly("EXIT", 0.58, 0.36, "half");
      this.fly("JOURNAL", 0.84, 0.72, "log");
      this.log("EXIT", action.reason + " · Net " + (pnl >= 0 ? "+" : "") + "$" + pnl.toFixed(2));
      this.recordAgentTask("EXIT", pos.symbol, "REPORTING", action.reason, 100, 1);

      this.state.trades.push({
        id: uid("half"),
        ts: Date.now(),
        symbol: pos.symbol,
        side: "HALF",
        price: action.fillPrice,
        sizeUsd: netProceeds,
        qty: sellQty,
        pnlUsd: pnl,
        reason: action.reason,
        feesUsd: action.feeUsd,
      });
      this.pushFlow("HALF", pos.symbol, netProceeds, action.reason);
      this.emitEvent("half_exit", pos.symbol, action.reason, pnl);
      this.dirty = true;
      return;
    }

    // CLOSE_ALL (Strategies A, B, C, D, E, F)
    const grossProceeds = pos.remainingQty * action.fillPrice;
    const netProceeds = Math.max(0, grossProceeds - action.feeUsd);
    const pnl = netProceeds - pos.remainingCostUsd;
    this.state.cash = roundMoney(this.state.cash + netProceeds);
    this.state.realizedPnl = roundMoney((this.state.realizedPnl ?? 0) + pnl);
    this.state.dailyRealizedPnl = roundMoney((this.state.dailyRealizedPnl ?? 0) + pnl);
    this.state.totalFeesUsd = (this.state.totalFeesUsd ?? 0) + action.feeUsd;
    this.state.exits += 1;
    this.state.position = null;
    this.soldIndex = Math.max(0, this.prices.length - 1);
    this.soldMarker = true;
    this.particles = pnl >= 0;

    if (pnl < 0) {
      this.state.consecutiveLosses = (this.state.consecutiveLosses ?? 0) + 1;
      this.state.cooldownUntil = Date.now() + POST_LOSS_COOLDOWN_MS;
      this.state.stoppedSymbols.push(pos.symbol, pos.address);
      this.state.stoppedSymbols = [...new Set(this.state.stoppedSymbols)].slice(-120);
      if (this.state.consecutiveLosses >= DEFAULT_RISK_CONFIG.maxConsecutiveLosses) {
        this.state.emergencyMode = true;
        this.log("RISK", "3 consecutive losses reached: emergency halt activated for today.");
      }
    } else {
      this.state.consecutiveLosses = 0;
    }

    if (action.strategy === "F_EMERGENCY") {
      this.state.emergencyMode = true;
    }

    this.pushTag(
      pos.symbol,
      action.tradeSide === "STOP" ? pos.symbol + " STOPPED" : pos.symbol + " SOLD",
      action.tradeSide === "STOP" ? "stopped" : "sold",
    );
    this.setPhase("exit");
    this.chiefState = action.strategy === "F_EMERGENCY" ? "EMERGENCY_MODE" : "EXIT_AUTHORIZED";
    this.fly("EXIT", 0.56, 0.48, action.tradeSide === "STOP" ? "stop" : "sold");
    this.fly("JOURNAL", 0.84, 0.72, "log");
    this.log("EXIT", action.reason + " · Net " + (pnl >= 0 ? "+" : "") + "$" + pnl.toFixed(2) + " (fee $" + action.feeUsd.toFixed(3) + ").");
    this.log("CHIEF", "Position closed. Equity $" + this.equity().toFixed(2) + ".");
    this.recordAgentTask("EXIT", pos.symbol, "REPORTING", action.reason, 100, 1);
    this.recordAgentTask("JOURNAL", pos.symbol, "REPORTING", "Logged exit (" + action.strategy + ")", 100, 1);

    this.state.trades.push({
      id: uid(action.tradeSide.toLowerCase()),
      ts: Date.now(),
      symbol: pos.symbol,
      side: action.tradeSide,
      price: action.fillPrice,
      sizeUsd: netProceeds,
      qty: pos.remainingQty,
      pnlUsd: pnl,
      reason: action.reason,
      feesUsd: action.feeUsd,
    });
    this.pushFlow(action.tradeSide, pos.symbol, netProceeds, action.reason);
    this.emitEvent(action.eventType, pos.symbol, action.reason, pnl);
    this.dirty = true;
  }

  private beginCooldown(reason: string): void {
    this.setPhase("cooldown");
    this.vetoStamp = reason === "veto";
    this.hudFlash = false;
    this.particles = false;
    this.parkAgents();
    this.fly("WAIT", 0.5, 0.78, "cooldown");
    this.log("WAIT", reason === "veto" ? "Cooldown after rejection. Next live SMC scan queued." : "Position closed. Scanning next live pair.");
  }

  /**
   * AMM depth from the pool's real reserves with constant-product math (x*y=k).
   * Asks/bids at +/-0.25%, 0.5%, 1%, 2%: USD size that moves the price to each level.
   */
  private rebuildAmmDepth(): void {
    const r = this.reserves;
    if (!r || !(r.base > 0)) return;
    const price = this.lastPrice > 0 ? this.lastPrice : this.candidate?.priceUsd ?? 0;
    if (!(price > 0)) return;
    const quoteUsd = r.quote > 0 && r.solUsd > 0 ? r.quote * r.solUsd : r.quoteUsd ?? 0;
    if (!(quoteUsd > 0)) return;
    const steps = [0.0025, 0.005, 0.01, 0.02];
    let askCum = 0;
    const asks = steps.map((d) => {
      const cum = quoteUsd * (Math.sqrt(1 + d) - 1);
      const size = cum - askCum;
      askCum = cum;
      return { price: price * (1 + d), size, depth: cum };
    });
    let bidCum = 0;
    const bids = steps.map((d) => {
      const cum = quoteUsd * (1 - Math.sqrt(1 - d));
      const size = cum - bidCum;
      bidCum = cum;
      return { price: price * (1 - d), size, depth: cum };
    });
    const maxDepth = Math.max(askCum, bidCum, 1e-9);
    this.asks = asks.reverse().map((row) => ({ ...row, depth: row.depth / maxDepth }));
    this.bids = bids.map((row) => ({ ...row, depth: row.depth / maxDepth }));
  }

  private checklist(): { authority: CheckStatus; liquidity: CheckStatus; top10: CheckStatus; monitor: string } {
    if (this.state.position) {
      return {
        authority: "pass",
        liquidity: "pass",
        top10: "pass",
        monitor: this.state.paused ? "Paused" : "EXIT A-F Active",
      };
    }
    const statusOf = (id: string): CheckStatus => this.checks.find((check) => check.id === id)?.status ?? "pending";
    let monitor = "Scanning";
    if (this.state.paused) monitor = "Paused";
    else if (this.state.emergencyMode) monitor = "Emergency Halt";
    else if (this.phase === "preflight") monitor = "SMC Analysis";
    else if (this.phase === "veto") monitor = "Vetoed";
    else if (this.phase === "approve") monitor = "Authorized";
    return {
      authority: statusOf("authority"),
      liquidity: statusOf("flow"),
      top10: statusOf("top10"),
      monitor,
    };
  }

  private equity(): number {
    const pos = this.state.position;
    if (!pos) return this.state.cash;
    const mark = this.lastPrice || pos.entryPrice;
    return this.state.cash + pos.remainingQty * mark;
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    this.phaseAt = Date.now();
  }

  private parkAgents(): void {
    this.flights = AGENTS.map((agent) => ({ agent, mode: "desk", x: 0.5, y: 0.86, effect: null }));
  }

  private armMonitorFlights(): void {
    this.parkAgents();
    this.fly("EXIT", 0.68, 0.54, "stopwatch");
    this.fly("RISK", 0.24, 0.34, "shield");
    this.fly("RUG", 0.36, 0.32, "shield");
    this.fly("SIGNAL", 0.78, 0.3, "radio");
    this.fly("TOKEN", 0.5, 0.16, "pulse");
  }

  private fly(agent: AgentId, x: number, y: number, effect: string | null): void {
    const existing = this.flights.find((flight) => flight.agent === agent);
    if (existing) {
      existing.mode = "fly";
      existing.x = x;
      existing.y = y;
      existing.effect = effect;
    } else {
      this.flights.push({ agent, mode: "fly", x, y, effect });
    }
  }

  private log(agent: string, action: string): void {
    this.state.logs.push({ ts: Date.now(), agent, action });
    if (this.state.logs.length > 300) this.state.logs = this.state.logs.slice(-240);
  }

  private pushTag(symbol: string, label: string, kind: Tag["kind"]): void {
    this.state.tags = [{ symbol, label, kind, ts: Date.now() }, ...this.state.tags.filter((t) => t.symbol !== symbol)].slice(0, 24);
  }

  private pushFlow(kind: string, symbol: string, amountUsd: number, note: string): void {
    const flow: FlowRecord = { ts: Date.now(), kind, symbol, amountUsd, equity: this.equity(), note };
    this.state.flows.push(flow);
    if (this.state.flows.length > 200) this.state.flows = this.state.flows.slice(-160);
  }

  private emitEvent(type: DeskEvent["type"], symbol: string, message: string, pnlUsd?: number): void {
    const event: DeskEvent = {
      id: uid("evt"),
      ts: Date.now(),
      type,
      symbol,
      message,
      equity: roundMoney(this.equity()),
      pnlUsd,
    };
    this.state.events.push(event);
    if (this.state.events.length > 300) this.state.events = this.state.events.slice(-240);
  }

  private fmtPrice(price: number): string {
    if (price >= 1) return price.toFixed(4);
    if (price >= 0.01) return price.toFixed(6);
    return price.toFixed(8);
  }


  private isManual(): boolean {
    return this.state.mode === "manual";
  }

  /** Owner request 2026-12-23: Grok Bot trades the demo account manually. Runs exactly once (persisted flag). */
  private async applyGrokManualMigration(): Promise<void> {
    const m = { ...(this.state.migrations ?? {}) };
    if (m.freshWallet100_grokManual_20261223) {
      this.state.migrations = m;
      return;
    }
    const now = Date.now();
    let closedAtLive: Record<string, unknown> | null = null;
    const openPos = this.state.position;
    if (openPos) {
      let live = 0;
      let source = "live";
      try {
        const upd = await this.market.refreshPair({
          symbol: openPos.symbol,
          name: openPos.name,
          address: openPos.address,
          pairAddress: openPos.pairAddress,
          dexId: openPos.dexId,
          priceUsd: openPos.entryPrice,
          liquidityUsd: openPos.initialLiquidityUsd ?? 0,
        } as Candidate);
        live = upd.priceUsd;
      } catch {
        live = 0;
      }
      if (!(live > 0)) {
        live = openPos.entryPrice;
        source = "entry price (live price unavailable)";
      }
      const proceeds = this.manualSellFill(openPos, live, openPos.remainingQty, openPos.initialLiquidityUsd ?? 0);
      const pnl = proceeds.net - openPos.remainingCostUsd;
      this.state.cash = roundMoney(this.state.cash + proceeds.net);
      closedAtLive = {
        symbol: openPos.symbol,
        pairAddress: openPos.pairAddress,
        livePrice: live,
        priceSource: source,
        fillPrice: proceeds.fill,
        proceedsUsd: roundMoney(proceeds.net),
        pnlUsd: roundMoney(pnl),
      };
      this.state.trades.push({
        id: uid("manual"),
        ts: now,
        symbol: openPos.symbol,
        side: "SELL",
        price: proceeds.fill,
        sizeUsd: roundMoney(proceeds.net),
        qty: openPos.remainingQty,
        pnlUsd: roundMoney(pnl),
        reason: "Closed at live price for fresh $100 Grok manual start",
        feesUsd: proceeds.fee,
      });
      this.emitEvent(
        "manual_exit",
        openPos.symbol,
        "Closed " + openPos.symbol + " at live price for fresh $100 Grok manual start · " + (pnl >= 0 ? "+" : "") + "$" + pnl.toFixed(2),
        roundMoney(pnl),
      );
    }
    const archive = { ...(this.state.archive ?? {}) };
    archive.preGrokManual20261223 = {
      archivedAt: now,
      cash: this.state.cash,
      equity: this.state.cash,
      startedAt: this.state.startedAt,
      scanned: this.state.scanned,
      vetoes: this.state.vetoes,
      entries: this.state.entries,
      exits: this.state.exits,
      closedOpenPosition: closedAtLive,
      positionBeforeClose: openPos ?? null,
      trades: this.state.trades,
      events: this.state.events,
      flows: this.state.flows,
      tags: this.state.tags,
      logs: this.state.logs,
      realizedPnl: this.state.realizedPnl ?? 0,
      totalFeesUsd: this.state.totalFeesUsd ?? 0,
      dailyStartEquity: this.state.dailyStartEquity,
      dailyRealizedPnl: this.state.dailyRealizedPnl ?? 0,
      consecutiveLosses: this.state.consecutiveLosses ?? 0,
      peakEquity: this.state.peakEquity,
      maxDrawdownPct: this.state.maxDrawdownPct ?? 0,
      emergencyMode: Boolean(this.state.emergencyMode),
      mode: this.state.mode ?? "auto",
      grokJournal: this.state.grokJournal ?? [],
    };
    this.state.archive = archive;
    this.state.position = null;
    this.state.cash = START_EQUITY;
    this.state.startedAt = now;
    this.state.scanned = 0;
    this.state.vetoes = 0;
    this.state.entries = 0;
    this.state.exits = 0;
    this.state.trades = [];
    this.state.events = [];
    this.state.tags = [];
    this.state.logs = [];
    this.state.stoppedSymbols = [];
    this.state.recentSymbols = [];
    this.state.grokJournal = [];
    this.state.flows = [
      { ts: now, kind: "SEED", symbol: "USD", amountUsd: START_EQUITY, equity: START_EQUITY, note: "Demo account funded at $100.00" },
    ];
    this.state.realizedPnl = 0;
    this.state.totalFeesUsd = 0;
    this.state.peakEquity = START_EQUITY;
    this.state.maxDrawdownPct = 0;
    this.state.dailyDate = utcDateKey(now);
    this.state.dailyStartEquity = START_EQUITY;
    this.state.dailyRealizedPnl = 0;
    this.state.consecutiveLosses = 0;
    this.state.emergencyMode = false;
    this.state.cooldownUntil = 0;
    this.state.mode = "manual";
    m.freshWallet100_grokManual_20261223 = true;
    m.freshWallet100_20261222 = true;
    m.resetDaily20261222 = true;
    this.state.migrations = m;
    this.dirty = true;
    this.log("CHIEF", "Mode: GROK MANUEL — Grok Bot trade lui-même");
    this.log("JOURNAL", "Nouveau portefeuille démo : 100 $ · Mode GROK MANUEL (demande du propriétaire). Historique précédent archivé.");
    console.log(
      "[migration] freshWallet100_grokManual_20261223 applied; cash 100; mode manual; closed position:",
      closedAtLive ? String(closedAtLive.symbol) : "none",
    );
  }

  /**
   * Owner-approved 2026-12-23: correct the ROBO manual trade (grok-mxzzv7mm-jys18) that was closed
   * at 13:33:08 Kuwait by the safety take-profit at 0.00313217. That price was a PENGU/SOL trade
   * price written onto ROBO by an async pool-trade poll (bad tick); ROBO really traded at 0.0002128.
   * Reprices the exit at the real 0.0002128 with the engine's own sell model and fixes cash,
   * realized/daily PnL, fees, peak equity and the SELL rows. Original bogus values are kept in
   * journal.correction. Runs exactly once (persisted flag). Mode is not changed.
   */
  private applyRoboBadTickCorrection(): void {
    const FLAG = "fixRoboBadTick_20261223";
    const m = { ...(this.state.migrations ?? {}) };
    if (m[FLAG]) return;
    const TRADE_ID = "grok-mxzzv7mm-jys18";
    const BOGUS_FILL = 0.0031321708431998716;
    const LIVE = 0.0002128;
    const LIQ = 47500;
    const journal = (this.state.grokJournal ?? []) as Array<GrokClosedTrade & { correction?: unknown }>;
    const j = journal.find((t) => t.id === TRADE_ID);
    let summary = "no matching bogus ROBO trade found; nothing changed";
    if (j && Math.abs(j.exitPrice - BOGUS_FILL) < 1e-12 && !this.state.position) {
      const qty = 93439.01977046467;
      const notional = qty * LIVE;
      const impactPct = Math.min(0.05, notional / (LIQ / 2 + notional));
      const fill = LIVE * (1 - DEFAULT_EXIT_CONFIG.exitBaseSlippagePct * 0.5 - impactPct);
      const gross = qty * fill;
      const exitFee = Math.round((gross * DEFAULT_EXIT_CONFIG.exitFeePct + DEFAULT_EXIT_CONFIG.exitNetworkFeeUsd) * 10000) / 10000;
      const net = Math.max(0, gross - exitFee);
      const proceeds = roundMoney(net);
      const bogusProceedsRaw = 291.92727334222576;
      const pnl = roundMoney(net - (j.costUsd - 0.06));
      const bogus = {
        exitPrice: j.exitPrice,
        proceedsUsd: j.proceedsUsd,
        pnlUsd: j.pnlUsd,
        pnlPct: j.pnlPct,
        feesUsd: j.feesUsd,
        exitType: j.exitType,
        cashAfter: this.state.cash,
      };
      const cashBefore = this.state.cash;
      j.exitPrice = fill;
      j.proceedsUsd = proceeds;
      j.pnlUsd = pnl;
      j.pnlPct = j.costUsd > 0 ? Math.round((pnl / j.costUsd) * 10000) / 100 : 0;
      j.feesUsd = Math.round((0.06 + exitFee) * 10000) / 10000;
      j.exitType = "corrected_bad_tick";
      j.exitNote =
        "Corrected: exit @ 0.00313217 was a bad tick (PENGU price written onto ROBO). Repriced at real ROBO market price 0.0002128 (on-chain swap 13:33:08) with normal sell fees/impact.";
      j.correction = {
        flag: FLAG,
        correctedAt: Date.now(),
        realLivePrice: LIVE,
        realLivePriceSource: "on-chain ROBO/SOL swap at 13:33:08 Kuwait (3.59066e-6 SOL) x SOL/USD 59.26 implied by DexScreener live 0.0002128 at entry",
        original: bogus,
      };
      // Cash: remove the bogus proceeds, add the corrected proceeds (delta keeps any later activity intact).
      this.state.cash = roundMoney(cashBefore - bogusProceedsRaw + net);
      const pnlDelta = pnl - bogus.pnlUsd;
      this.state.realizedPnl = roundMoney((this.state.realizedPnl ?? 0) + pnlDelta);
      this.state.dailyRealizedPnl = roundMoney((this.state.dailyRealizedPnl ?? 0) + pnlDelta);
      this.state.totalFeesUsd = Math.round(((this.state.totalFeesUsd ?? 0) - 0.7397 + exitFee) * 10000) / 10000;
      // Peak equity was set by the fake win; recompute from the corrected equity, never below the $100 start.
      this.state.peakEquity = Math.max(START_EQUITY, this.equity());
      if (pnl < 0) this.state.consecutiveLosses = Math.max(this.state.consecutiveLosses ?? 0, 1);
      for (const t of this.state.trades) {
        if (t.symbol === "ROBO" && t.side === "SELL" && Math.abs(t.price - BOGUS_FILL) < 1e-12) {
          t.price = fill;
          t.sizeUsd = proceeds;
          t.pnlUsd = pnl;
          t.feesUsd = exitFee;
          t.reason = "corrected_bad_tick: SELL ROBO repriced at real 0.0002128 (original bogus exit 0.00313217)";
        }
      }
      for (const f of this.state.flows) {
        if (f.symbol === "ROBO" && f.kind === "SELL" && Math.abs(f.amountUsd - bogusProceedsRaw) < 1e-6) {
          f.amountUsd = net;
          f.equity = this.state.cash;
          f.note = "corrected_bad_tick: SELL ROBO repriced at real 0.0002128 (original bogus exit 0.00313217, proceeds $291.93)";
        }
      }
      for (const e of this.state.events) {
        if (e.symbol === "ROBO" && e.type === "tp2_exit" && e.message.includes("0.00313217")) {
          e.type = "corrected_bad_tick" as DeskEvent["type"];
          e.equity = this.state.cash;
          e.pnlUsd = pnl;
          e.message =
            "Corrected bad tick: SELL ROBO @ " + fill.toFixed(8) + " (real market 0.0002128) · " + (pnl >= 0 ? "+" : "-") + "$" + Math.abs(pnl).toFixed(2) + " · original bogus exit @ 0.00313217 (+$271.93) discarded";
        }
      }
      summary =
        "cash " + cashBefore.toFixed(2) + " -> " + this.state.cash.toFixed(2) + "; exit fill " + fill.toFixed(8) + "; pnl " + pnl.toFixed(2);
      this.log(
        "JOURNAL",
        "Correction (bad tick): ROBO exit repriced from bogus 0.00313217 to " + fill.toFixed(8) + " (real market 0.0002128). Equity $" + this.equity().toFixed(2) + ".",
      );
    }
    m[FLAG] = true;
    this.state.migrations = m;
    this.dirty = true;
    console.log("[migration] " + FLAG + ": " + summary);
  }

  /** Same cost model as the automatic engine. */
  private manualBuyFill(livePrice: number, usd: number, liquidityUsd: number): { fill: number; fee: number; impactPct: number; slipPct: number } {
    const impactPct = liquidityUsd > 0 ? usd / (liquidityUsd / 2 + usd) : 0.01;
    const slipPct = DEFAULT_RISK_CONFIG.baseSlippagePct * 0.5;
    const fill = livePrice * (1 + impactPct + slipPct);
    const fixed = (DEFAULT_RISK_CONFIG.networkFeeRoundTripUsd + DEFAULT_RISK_CONFIG.expectedFailedTxCostUsd) * 0.5;
    const fee = Math.round((usd * DEFAULT_RISK_CONFIG.entryFeePct + fixed) * 10000) / 10000;
    return { fill, fee, impactPct, slipPct };
  }

  private manualSellFill(
    _pos: unknown,
    livePrice: number,
    qty: number,
    liquidityUsd: number,
  ): { fill: number; fee: number; net: number } {
    const notional = qty * livePrice;
    const impactPct = liquidityUsd > 0 ? Math.min(0.05, notional / (liquidityUsd / 2 + notional)) : 0.004;
    const fill = livePrice * (1 - DEFAULT_EXIT_CONFIG.exitBaseSlippagePct * 0.5 - impactPct);
    const gross = qty * fill;
    const fee = Math.round((gross * DEFAULT_EXIT_CONFIG.exitFeePct + DEFAULT_EXIT_CONFIG.exitNetworkFeeUsd) * 10000) / 10000;
    return { fill, fee, net: Math.max(0, gross - fee) };
  }

  private positionLiquidity(pos: Position): number {
    if (this.candidate && this.candidate.pairAddress === pos.pairAddress && this.candidate.liquidityUsd > 0) {
      return this.candidate.liquidityUsd;
    }
    const cached = this.market.list().find((c) => c.pairAddress === pos.pairAddress);
    return cached?.liquidityUsd || pos.initialLiquidityUsd || 0;
  }

  private focusCandidate(c: Candidate): void {
    if (this.candidate?.pairAddress === c.pairAddress) return;
    this.candidate = { ...c };
    this.openPrice = c.priceUsd;
    this.lastPrice = c.priceUsd;
    this.lastPricePair = c.pairAddress;
    this.lastPriceConfirmedAt = Date.now();
    this.dexRef = { pair: c.pairAddress, price: c.priceUsd, at: Date.now() };
    this.prices = [c.priceUsd];
    this.marketTrades = [];
    this.chartCandles = [];
    this.chartCandlesPair = "";
    this.chartHistoryPair = "";
    this.ohlcvPollAt = 0;
    this.tradePollAt = 0;
    this.reservePollAt = 0;
    void this.hydrateActiveChart();
  }

  private async resolvePair(pairAddress?: string, address?: string): Promise<Candidate | null> {
    const list = this.market.list();
    if (pairAddress) {
      const hit = list.find((c) => c.pairAddress === pairAddress);
      if (hit) return { ...hit };
    }
    if (!pairAddress && address) {
      const hits = list.filter((c) => c.address === address).sort((a, b) => b.liquidityUsd - a.liquidityUsd);
      if (hits[0]) return { ...hits[0] };
    }
    let pa = pairAddress;
    let extra = pa ? await dexPairByAddress(pa) : null;
    if (!extra && address) {
      const found = await dexPairsByToken(address);
      if (found) {
        pa = found.pairAddress;
        extra = found.extra;
      }
    }
    if (!extra || !pa || !(extra.priceUsd && extra.priceUsd > 0) || !extra.address) return null;
    const symbol = (extra.symbol ?? "TOKEN").slice(0, 16);
    return {
      symbol,
      name: extra.name ?? symbol,
      address: extra.address,
      pairAddress: pa,
      dexId: extra.dexId ?? "solana",
      priceUsd: extra.priceUsd,
      liquidityUsd: extra.liquidityUsd ?? 0,
      volumeH1: extra.volumeH1 ?? 0,
      volumeH24: extra.volumeH24 ?? 0,
      priceChangeH24: extra.priceChangeH24 ?? 0,
      priceChangeM5: extra.priceChangeM5 ?? 0,
      mintAuthority: null,
      freezeAuthority: null,
      authorityKnown: false,
      top10Pct: 0,
      top10Known: false,
      mixerCluster: false,
      clusterKnown: false,
      riskSource: "dexscreener",
      source: "dexscreener",
      color: "#00E5FF",
      updatedAt: Date.now(),
    };
  }

  private async livePriceOf(c: Candidate): Promise<{ price: number; candidate: Candidate }> {
    try {
      const upd = await this.market.refreshPair(c);
      if (upd.priceUsd > 0 && Date.now() - upd.updatedAt < 120_000) return { price: upd.priceUsd, candidate: { ...c, ...upd } };
    } catch {
      // fall through
    }
    const extra = await dexPairByAddress(c.pairAddress);
    if (extra?.priceUsd && extra.priceUsd > 0 && Date.now() - extra.at < 120_000) {
      return { price: extra.priceUsd, candidate: { ...c, liquidityUsd: extra.liquidityUsd ?? c.liquidityUsd } };
    }
    return { price: 0, candidate: c };
  }

  async grokMarket(opts: { candles?: boolean; risk?: boolean; limit?: number } = {}): Promise<Record<string, unknown>> {
    await this.market.refreshUniverse();
    const limit = Math.max(1, Math.min(60, opts.limit ?? 40));
    // Rank: active liquid pairs first (liq >= $15k, by 1h volume), then the rest by liquidity.
    const all = this.market.list().filter((c) => c.priceUsd > 0);
    const activeRank = all.filter((c) => c.liquidityUsd >= 15_000).sort((a, b) => b.volumeH1 - a.volumeH1);
    const activeSet = new Set(activeRank.map((c) => c.pairAddress));
    const list = [...activeRank, ...all.filter((c) => !activeSet.has(c.pairAddress))].slice(0, limit);
    const extras = await dexExtras(list.map((c) => c.pairAddress));
    const withCandles = opts.candles !== false;
    const withRisk = opts.risk !== false;
    // Prioritize open position and active liquid pairs (not dead $1-volume pools) for risk and fresh candles.
    const posPair = this.state.position?.pairAddress ?? "";
    const activeByVol = list
      .filter((c) => {
        const ex = extras.get(c.pairAddress);
        const liq = ex?.liquidityUsd ?? c.liquidityUsd;
        const vol1h = ex?.volumeH1 ?? c.volumeH1;
        return liq >= 15_000 && vol1h >= 5_000;
      })
      .sort((a, b) => (extras.get(b.pairAddress)?.volumeH1 ?? b.volumeH1) - (extras.get(a.pairAddress)?.volumeH1 ?? a.volumeH1));
    const priorityPairs: Candidate[] = [];
    const seenPri = new Set<string>();
    const addPri = (c: Candidate | undefined) => {
      if (!c || seenPri.has(c.pairAddress)) return;
      seenPri.add(c.pairAddress);
      priorityPairs.push(c);
    };
    if (posPair) addPri(list.find((c) => c.pairAddress === posPair) ?? this.market.list().find((c) => c.pairAddress === posPair));
    for (const c of activeByVol) addPri(c);
    for (const c of list) addPri(c);

    const riskMap = new Map<string, Candidate>();
    if (withRisk) {
      const top = priorityPairs.slice(0, 12);
      for (let i = 0; i < top.length; i += 4) {
        const chunk = top.slice(i, i + 4);
        const res = await Promise.all(chunk.map((c) => Promise.race([this.market.loadRisk(c).catch(() => c), new Promise<Candidate>((res2) => setTimeout(() => res2(c), 4000).unref())])));
        res.forEach((c) => riskMap.set(c.pairAddress, c));
      }
    }
    const candleMap = new Map<string, number[]>();
    const candleAgeMap = new Map<string, number | null>();
    const candleSrcMap = new Map<string, string>();
    if (withCandles) {
      // Fresh 1m candles (< 3 min old): GeckoTerminal when it answers, otherwise real on-chain swaps via Solana RPC,
      // extended or replaced by real DexScreener-sampled 1m bars.
      const deadline = Date.now() + 25_000;
      const withTimeout = <T,>(pr: Promise<T>, ms: number): Promise<T | null> =>
        Promise.race([pr, new Promise<null>((res) => setTimeout(() => res(null), Math.max(0, ms)).unref())]);
      const store = (c: Candidate, pick: CandleSeries | null) => {
        if (!pick) return;
        candleMap.set(c.pairAddress, pick.candles.slice(-30).map((k) => k.c));
        candleSrcMap.set(c.pairAddress, pick.src);
        candleAgeMap.set(c.pairAddress, pick.fetchedAt != null ? Math.max(0, Math.round((Date.now() - pick.fetchedAt) / 1000)) : null);
      };
      // 1) Every returned pair: attach real candles that are already cached (no network).
      const cachedOnly = (c: Candidate) => {
        let base: CandleSeries | null = null;
        const g = this.market.ohlcvCached(c.pairAddress, 180_000);
        if (g.length > 0) base = { candles: g, src: "geckoterminal", fetchedAt: this.market.ohlcvFetchedAt(c.pairAddress) };
        const rc = this.market.rpcMinuteCached(c.pairAddress);
        if (rc.length > (base?.candles.length ?? 0)) base = { candles: rc, src: "solana-rpc", fetchedAt: this.market.rpcMinuteFetchedAt(c.pairAddress) };
        const samp = this.market.sampledCandles(c.pairAddress).candles;
        const pick = pickCachedCandles(base, samp, this.market.samplerDebug.lastAt || null, c.priceUsd, Date.now());
        if (pick && pick.candles.length > (candleMap.get(c.pairAddress)?.length ?? 0)) store(c, pick);
      };
      const returned: Candidate[] = [...list];
      if (posPair && !returned.some((c) => c.pairAddress === posPair)) {
        const pc = this.market.list().find((c) => c.pairAddress === posPair);
        if (pc) returned.push(pc);
      }
      for (const c of returned) cachedOnly(c);

      // 2) Network budget goes first to the open position and pairs that pass the trading hard filters
      //    and still have fewer than 20 candles.
      const metrics = (c: Candidate) => {
        const ex = extras.get(c.pairAddress);
        return {
          pairAddress: c.pairAddress,
          liquidityUsd: ex?.liquidityUsd ?? c.liquidityUsd,
          volumeH1: ex?.volumeH1 ?? c.volumeH1,
          pairAgeMinutes: ex?.pairCreatedAt ? (Date.now() - ex.pairCreatedAt) / 60_000 : null,
        };
      };
      const ranked = rankCandlePriority(returned.filter((c) => c.liquidityUsd > 0).map((c) => ({ c, ...metrics(c) })), posPair).map((x) => x.c);
      const targets = ranked
        .filter((c) => c.pairAddress === posPair || (candleMap.get(c.pairAddress)?.length ?? 0) < 20)
        .slice(0, 12);
      const geckoOkRecently = this.market.geckoHealthy();
      const one = async (c: Candidate) => {
        let cs: OhlcvCandle[] = [];
        let src = "";
        let fetchedAt: number | null = null;
        if (geckoOkRecently && deadline - Date.now() > 3000) {
          cs = (await withTimeout(this.market.loadOhlcvCandles(c.pairAddress, 180_000).catch(() => []), 5000)) ?? [];
          if (cs.length > 0) {
            src = "geckoterminal";
            fetchedAt = this.market.ohlcvFetchedAt(c.pairAddress);
          }
        }
        if (cs.length < 20) {
          let rc = this.market.rpcMinuteCached(c.pairAddress);
          if (rc.length < 20 && deadline - Date.now() > 1500) {
            const fresh = (await withTimeout(this.market.loadRpcMinuteCandles(c.pairAddress, c.address, c.priceUsd).catch(() => []), Math.min(12_000, deadline - Date.now()))) ?? [];
            if (fresh.length > rc.length) rc = fresh;
          }
          if (rc.length > cs.length) {
            cs = rc;
            src = "solana-rpc";
            fetchedAt = this.market.rpcMinuteFetchedAt(c.pairAddress);
          }
        }
        const samp = this.market.sampledCandles(c.pairAddress).candles;
        const pick = pickCachedCandles(cs.length > 0 ? { candles: cs, src, fetchedAt } : null, samp, this.market.samplerDebug.lastAt || null, c.priceUsd, Date.now());
        if (pick && pick.candles.length >= (candleMap.get(c.pairAddress)?.length ?? 0)) store(c, pick);
      };
      for (let i = 0; i < targets.length && deadline - Date.now() > 1500; i += 4) {
        await Promise.all(targets.slice(i, i + 4).map((c) => one(c)));
      }
    }
    const pairs = list.map((c) => {
      const e = extras.get(c.pairAddress);
      const r = riskMap.get(c.pairAddress) ?? c;
      const closes = candleMap.get(c.pairAddress);
      const candlesAgeSec = candleAgeMap.get(c.pairAddress) ?? null;
      const ageMs = e?.pairCreatedAt ? Date.now() - e.pairCreatedAt : null;
      return {
        symbol: c.symbol,
        name: c.name,
        address: c.address,
        pairAddress: c.pairAddress,
        dex: c.dexId,
        price: e?.priceUsd ?? c.priceUsd,
        liquidityUsd: e?.liquidityUsd ?? c.liquidityUsd,
        volume: { m5: e?.volumeM5 ?? null, h1: e?.volumeH1 ?? c.volumeH1, h24: e?.volumeH24 ?? c.volumeH24 },
        priceChange: {
          m5: e?.priceChangeM5 ?? c.priceChangeM5,
          h1: e?.priceChangeH1 ?? null,
          h6: e?.priceChangeH6 ?? null,
          h24: e?.priceChangeH24 ?? c.priceChangeH24,
        },
        txns: { m5: { buys: e?.buysM5 ?? null, sells: e?.sellsM5 ?? null }, h1: { buys: e?.buysH1 ?? null, sells: e?.sellsH1 ?? null } },
        fdv: e?.fdv ?? null,
        marketCap: e?.marketCap ?? null,
        pairCreatedAt: e?.pairCreatedAt ?? null,
        pairAgeMinutes: ageMs != null ? Math.round(ageMs / 60_000) : null,
        rugcheck: {
          checked: Boolean(r.authorityKnown || r.top10Known),
          mintAuthority: r.authorityKnown ? (r.mintAuthority ? "set" : null) : null,
          freezeAuthority: r.authorityKnown ? r.freezeAuthority : null,
          top10Pct: r.top10Known ? Math.round(r.top10Pct * 100) / 100 : null,
          mixerOrInsiderCluster: r.clusterKnown ? r.mixerCluster : null,
        },
        candles1m: closes && closes.length ? closes : null,
        candlesAgeSec: closes && closes.length ? candlesAgeSec : null,
        candlesSource: closes && closes.length ? candleSrcMap.get(c.pairAddress) ?? null : null,
        updatedAt: c.updatedAt,
      };
    });
    return {
      ok: true,
      serverTime: Date.now(),
      mode: this.isManual() ? "manual" : "auto",
      feed: this.market.feedStatus(),
      count: pairs.length,
      pairs,
      position: this.grokPositionView(),
      wallet: { cash: roundMoney(this.state.cash), equity: roundMoney(this.equity()) },
    };
  }

  private grokPositionView(): Record<string, unknown> | null {
    const pos = this.state.position;
    if (!pos) return null;
    const price = this.candidate?.pairAddress === pos.pairAddress && this.lastPrice > 0 ? this.lastPrice : pos.entryPrice;
    const mp = pos.manual;
    return {
      symbol: pos.symbol,
      address: pos.address,
      pairAddress: pos.pairAddress,
      dex: pos.dexId,
      strategy: pos.strategy ?? null,
      entryPrice: pos.entryPrice,
      price,
      qty: pos.qty,
      remainingQty: pos.remainingQty,
      costUsd: pos.costUsd,
      remainingCostUsd: pos.remainingCostUsd,
      valueUsd: roundMoney(pos.remainingQty * price),
      pnlUsd: roundMoney(pos.remainingQty * price - pos.remainingCostUsd + (mp?.realizedPnlUsd ?? 0)),
      pnlPct: pos.entryPrice > 0 ? Math.round(((price - pos.entryPrice) / pos.entryPrice) * 10000) / 100 : 0,
      halved: pos.halved,
      stopPrice: pos.stopPrice,
      takeProfitPrice: mp?.takeProfitPrice ?? null,
      trailPrice: pos.trailPrice,
      peakPrice: pos.peakPrice,
      stopPct: mp?.stopPct ?? null,
      takeProfitPct: mp?.takeProfitPct ?? null,
      trailPct: mp?.trailPct ?? null,
      note: mp?.note ?? null,
      openedAt: pos.openedAt,
    };
  }

  async grokBuy(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    if (!this.isManual()) return { status: 409, body: { ok: false, error: "manual mode is off" } };
    if (this.state.position) {
      return { status: 409, body: { ok: false, error: "a position is already open (" + this.state.position.symbol + "); max 1 at a time" } };
    }
    const usd = Number(body.usd);
    const stopPct = Number(body.stopPct);
    const tp = body.takeProfitPct == null ? null : Number(body.takeProfitPct);
    const trail = body.trailPct == null ? null : Number(body.trailPct);
    const note = typeof body.note === "string" ? body.note.slice(0, 240) : "";
    const pairAddress = typeof body.pairAddress === "string" && body.pairAddress ? body.pairAddress : undefined;
    const address = typeof body.address === "string" && body.address ? body.address : undefined;
    if (!pairAddress && !address) return { status: 400, body: { ok: false, error: "pairAddress or address required" } };
    if (!(usd > 0)) return { status: 400, body: { ok: false, error: "usd must be > 0" } };
    if (usd > this.state.cash + 1e-9) return { status: 400, body: { ok: false, error: "usd exceeds cash $" + this.state.cash.toFixed(2) } };
    if (!(stopPct > 0 && stopPct < 100)) return { status: 400, body: { ok: false, error: "stopPct must be between 0 and 100 (percent)" } };
    if (tp != null && !(tp > 0)) return { status: 400, body: { ok: false, error: "takeProfitPct must be > 0" } };
    if (trail != null && !(trail > 0 && trail < 100)) return { status: 400, body: { ok: false, error: "trailPct must be between 0 and 100" } };

    const resolved = await this.resolvePair(pairAddress, address);
    if (!resolved) return { status: 404, body: { ok: false, error: "pair not found on live Solana feeds" } };
    const expectedRaw = body.expectedPrice ?? body.expectedPriceUsd;
    const expectedPrice = expectedRaw == null ? null : Number(expectedRaw);
    if (expectedPrice != null && !(expectedPrice > 0)) return { status: 400, body: { ok: false, error: "expectedPrice must be > 0" } };
    const dryRun = body.dryRun === true;
    // Always fetch a fresh DexScreener price of this exact pair at buy time; never fill on a cached/stale price.
    const fresh = await dexPairFresh(resolved.pairAddress);
    const confirmed =
      this.lastPricePair && this.lastPrice > 0 && this.lastPriceConfirmedAt > 0
        ? { pair: this.lastPricePair, price: this.lastPrice, at: this.lastPriceConfirmedAt }
        : null;
    const verdict = checkBuyPrice({
      pair: resolved.pairAddress,
      fresh: fresh && fresh.priceUsd ? { pair: fresh.pairAddress, price: fresh.priceUsd, at: fresh.at, source: "dexscreener" } : null,
      expectedPrice,
      confirmed,
      now: Date.now(),
    });
    const priceCheck = {
      freshPrice: fresh?.priceUsd ?? null,
      priceAgeMs: verdict.priceAgeMs ?? (fresh ? Date.now() - fresh.at : null),
      expectedPrice,
      reference: verdict.reference ?? null,
      maxAgeMs: 20000,
      maxDeviationPct: 3,
    };
    if (!verdict.ok) {
      this.log("RISK", "GROK MANUAL BUY refused " + resolved.symbol + ": " + verdict.error);
      return { status: verdict.status, body: { ok: false, error: verdict.error, symbol: resolved.symbol, pairAddress: resolved.pairAddress, priceCheck, dryRun } };
    }
    const live = fresh!.priceUsd!;
    const c: Candidate = {
      ...resolved,
      priceUsd: live,
      liquidityUsd: fresh?.liquidityUsd && fresh.liquidityUsd > 0 ? fresh.liquidityUsd : resolved.liquidityUsd,
    };
    if (this.state.position) return { status: 409, body: { ok: false, error: "a position was opened meanwhile" } };
    if (dryRun) {
      return { status: 200, body: { ok: true, dryRun: true, wouldFill: true, symbol: c.symbol, pairAddress: c.pairAddress, livePrice: live, priceCheck, note: "dry run: nothing filled" } };
    }

    const f = this.manualBuyFill(live, usd, c.liquidityUsd);
    const qty = Math.max(0.01, usd - f.fee) / f.fill;
    const now = Date.now();
    const executionId = uid("grok");
    const stopPrice = f.fill * (1 - stopPct / 100);
    const tpPrice = tp != null ? f.fill * (1 + tp / 100) : null;
    this.focusCandidate({ ...c, priceUsd: live });
    const pos: Position = {
      symbol: c.symbol,
      name: c.name,
      address: c.address,
      pairAddress: c.pairAddress,
      dexId: c.dexId,
      entryPrice: f.fill,
      qty,
      remainingQty: qty,
      costUsd: usd,
      remainingCostUsd: usd,
      stopPrice,
      halfPrice: tpPrice ?? f.fill * 2,
      halved: false,
      peakPrice: f.fill,
      trailPrice: null,
      openedAt: now,
      entryIndex: Math.max(0, this.prices.length - 1),
      executionId,
      entryFeeUsd: f.fee,
      entrySlippagePct: f.slipPct + f.impactPct,
      targetPrice: tpPrice ?? undefined,
      initialLiquidityUsd: c.liquidityUsd,
      strategy: "grok-manual",
      manual: {
        stopPct,
        takeProfitPct: tp,
        trailPct: trail,
        note,
        takeProfitPrice: tpPrice,
        realizedPnlUsd: 0,
        proceedsUsd: 0,
        exitFeesUsd: 0,
        partials: [],
      },
    };
    this.state.cash = roundMoney(this.state.cash - usd);
    this.state.totalFeesUsd = (this.state.totalFeesUsd ?? 0) + f.fee;
    this.state.entries += 1;
    this.state.position = pos;
    this.lastPrice = live;
    this.lastPricePair = pos.pairAddress;
    this.lastPriceConfirmedAt = now;
    this.dexRef = { pair: pos.pairAddress, price: live, at: now };
    this.soldIndex = null;
    this.soldMarker = false;
    this.setPhase("hold");
    this.chiefState = "POSITION_MANAGEMENT";
    this.phaseAt = now;
    this.armMonitorFlights();
    this.pushTag(c.symbol, c.symbol + " LONG", "entry");
    this.fly("SNIPER", 0.56, 0.42, "entry");
    this.fly("EXIT", 0.68, 0.52, "stopwatch");
    this.log(
      "SNIPER",
      "GROK MANUAL BUY " + c.symbol + " $" + usd.toFixed(2) + " @ " + this.fmtPrice(f.fill) + " (live " + this.fmtPrice(live) +
        ", fee $" + f.fee.toFixed(3) + ", impact " + ((f.impactPct + f.slipPct) * 100).toFixed(2) + "%)" + (note ? " · " + note : ""),
    );
    this.log(
      "EXIT",
      "Safety armed on " + c.symbol + ": SL " + this.fmtPrice(stopPrice) + " (-" + stopPct + "%)" +
        (tpPrice ? " · TP " + this.fmtPrice(tpPrice) + " (+" + tp + "%)" : "") + (trail != null ? " · trail " + trail + "%" : ""),
    );
    this.state.trades.push({
      id: uid("buy"),
      ts: now,
      symbol: c.symbol,
      side: "BUY",
      price: f.fill,
      sizeUsd: usd,
      qty,
      pnlUsd: 0,
      reason: "Grok manual trade" + (note ? " · " + note : ""),
      executionId,
      feesUsd: f.fee,
      slippagePct: f.slipPct + f.impactPct,
    });
    this.pushFlow("BUY", c.symbol, -usd, "Grok manual buy " + c.symbol + (note ? " · " + note : ""));
    this.emitEvent(
      "entry",
      c.symbol,
      "Grok manual trade: BUY " + c.symbol + " $" + usd.toFixed(2) + " @ " + this.fmtPrice(f.fill) + (note ? " · " + note : ""),
    );
    this.dirty = true;
    this.scheduleChangeSave();
    this.broadcast(true);
    return {
      status: 200,
      body: {
        ok: true,
        executionId,
        symbol: c.symbol,
        pairAddress: c.pairAddress,
        livePrice: live,
        fillPrice: f.fill,
        feeUsd: f.fee,
        impactPct: Math.round((f.impactPct + f.slipPct) * 10000) / 100,
        qty,
        usd,
        stopPrice,
        takeProfitPrice: tpPrice,
        cash: this.state.cash,
        position: this.grokPositionView(),
      },
    };
  }

  async grokSell(body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const pos = this.state.position;
    if (!pos) return { status: 409, body: { ok: false, error: "no open position" } };
    if (pos.strategy !== "grok-manual") return { status: 409, body: { ok: false, error: "open position is not a Grok manual trade" } };
    const fraction = body.fraction == null ? 1 : Number(body.fraction);
    const note = typeof body.note === "string" ? body.note.slice(0, 240) : "";
    if (!(fraction > 0 && fraction <= 1)) return { status: 400, body: { ok: false, error: "fraction must be in (0, 1]" } };
    const c: Candidate = {
      ...(this.candidate && this.candidate.pairAddress === pos.pairAddress ? this.candidate : ({} as Candidate)),
      symbol: pos.symbol,
      name: pos.name,
      address: pos.address,
      pairAddress: pos.pairAddress,
      dexId: pos.dexId,
      priceUsd: pos.entryPrice,
      liquidityUsd: this.positionLiquidity(pos),
    };
    const { price: live } = await this.livePriceOf(c);
    if (!(live > 0)) return { status: 503, body: { ok: false, error: "no fresh live price for " + pos.symbol } };
    if (this.state.position !== pos) return { status: 409, body: { ok: false, error: "position changed meanwhile (safety exit?)" } };
    if (this.candidate?.pairAddress === pos.pairAddress) {
      this.dexRef = { pair: pos.pairAddress, price: live, at: Date.now() };
      this.applyLivePrice(live, pos.pairAddress, "dexscreener");
    }
    const full = fraction >= 0.999 || pos.remainingQty * (1 - fraction) * live < 0.01;
    const res = full
      ? this.closeManual(pos, live, "manual_exit", "SELL", note)
      : this.partialManual(pos, live, fraction, note);
    this.scheduleChangeSave();
    this.broadcast(true);
    return { status: 200, body: { ok: true, livePrice: live, ...res, cash: this.state.cash, equity: roundMoney(this.equity()) } };
  }

  private partialManual(pos: Position, live: number, fraction: number, note: string): Record<string, unknown> {
    const mp = pos.manual!;
    const sellQty = pos.remainingQty * fraction;
    const f = this.manualSellFill(pos, live, sellQty, this.positionLiquidity(pos));
    const costPart = pos.remainingCostUsd * fraction;
    const pnl = f.net - costPart;
    pos.remainingQty -= sellQty;
    pos.remainingCostUsd -= costPart;
    if (Math.abs(fraction - 0.5) < 0.011 || fraction >= 0.5) pos.halved = true;
    mp.realizedPnlUsd += pnl;
    mp.proceedsUsd += f.net;
    mp.exitFeesUsd += f.fee;
    mp.partials.push({ ts: Date.now(), fraction, price: f.fill, proceedsUsd: roundMoney(f.net), pnlUsd: roundMoney(pnl), note });
    this.state.cash = roundMoney(this.state.cash + f.net);
    this.state.realizedPnl = roundMoney((this.state.realizedPnl ?? 0) + pnl);
    this.state.dailyRealizedPnl = roundMoney((this.state.dailyRealizedPnl ?? 0) + pnl);
    this.state.totalFeesUsd = (this.state.totalFeesUsd ?? 0) + f.fee;
    this.particles = true;
    this.setPhase("half");
    this.phaseAt = Date.now();
    this.log("EXIT", "GROK MANUAL PARTIAL SELL " + Math.round(fraction * 100) + "% " + pos.symbol + " @ " + this.fmtPrice(f.fill) + " · Net " + (pnl >= 0 ? "+" : "") + "$" + pnl.toFixed(2) + (note ? " · " + note : ""));
    this.state.trades.push({
      id: uid("half"),
      ts: Date.now(),
      symbol: pos.symbol,
      side: "HALF",
      price: f.fill,
      sizeUsd: roundMoney(f.net),
      qty: sellQty,
      pnlUsd: roundMoney(pnl),
      reason: "Grok manual partial sell " + Math.round(fraction * 100) + "%" + (note ? " · " + note : ""),
      feesUsd: f.fee,
    });
    this.pushFlow("HALF", pos.symbol, f.net, "Grok manual partial sell " + pos.symbol);
    this.emitEvent("half_exit", pos.symbol, "Grok manual trade: sold " + Math.round(fraction * 100) + "% of " + pos.symbol + " @ " + this.fmtPrice(f.fill) + (note ? " · " + note : ""), roundMoney(pnl));
    this.dirty = true;
    return { action: "partial", fraction, symbol: pos.symbol, fillPrice: f.fill, proceedsUsd: roundMoney(f.net), pnlUsd: roundMoney(pnl), feeUsd: f.fee, position: this.grokPositionView() };
  }

  private closeManual(
    pos: Position,
    live: number,
    eventType: DeskEvent["type"],
    side: "SELL" | "STOP" | "TRAIL",
    note: string,
    label = "Grok manual trade: SELL",
  ): Record<string, unknown> {
    const mp = pos.manual!;
    const f = this.manualSellFill(pos, live, pos.remainingQty, this.positionLiquidity(pos));
    const pnl = f.net - pos.remainingCostUsd;
    const totalPnl = pnl + mp.realizedPnlUsd;
    const now = Date.now();
    this.state.cash = roundMoney(this.state.cash + f.net);
    this.state.realizedPnl = roundMoney((this.state.realizedPnl ?? 0) + pnl);
    this.state.dailyRealizedPnl = roundMoney((this.state.dailyRealizedPnl ?? 0) + pnl);
    this.state.totalFeesUsd = (this.state.totalFeesUsd ?? 0) + f.fee;
    this.state.exits += 1;
    this.state.position = null;
    if (totalPnl < 0) this.state.consecutiveLosses = (this.state.consecutiveLosses ?? 0) + 1;
    else this.state.consecutiveLosses = 0;
    this.soldIndex = Math.max(0, this.prices.length - 1);
    this.soldMarker = true;
    this.particles = totalPnl >= 0;
    this.pushTag(pos.symbol, side === "STOP" ? pos.symbol + " STOPPED" : pos.symbol + " SOLD", side === "STOP" ? "stopped" : "sold");
    this.setPhase("exit");
    this.phaseAt = now;
    this.chiefState = "EXIT_AUTHORIZED";
    this.fly("EXIT", 0.56, 0.48, side === "STOP" ? "stop" : "sold");
    this.fly("JOURNAL", 0.84, 0.72, "log");
    this.log("EXIT", label + " " + pos.symbol + " @ " + this.fmtPrice(f.fill) + " · Net " + (totalPnl >= 0 ? "+" : "") + "$" + totalPnl.toFixed(2) + (note ? " · " + note : ""));
    this.log("CHIEF", "Position closed. Equity $" + this.equity().toFixed(2) + ".");
    this.state.trades.push({
      id: uid(side.toLowerCase()),
      ts: now,
      symbol: pos.symbol,
      side,
      price: f.fill,
      sizeUsd: roundMoney(f.net),
      qty: pos.remainingQty,
      pnlUsd: roundMoney(pnl),
      reason: label + (note ? " · " + note : ""),
      feesUsd: f.fee,
    });
    this.pushFlow(side, pos.symbol, f.net, label + " " + pos.symbol);
    this.emitEvent(eventType, pos.symbol, label + " " + pos.symbol + " @ " + this.fmtPrice(f.fill) + " · " + (totalPnl >= 0 ? "+" : "") + "$" + totalPnl.toFixed(2) + (note ? " · " + note : ""), roundMoney(totalPnl));
    const proceeds = mp.proceedsUsd + f.net;
    const rec: GrokClosedTrade = {
      id: pos.executionId ?? uid("grok"),
      symbol: pos.symbol,
      address: pos.address,
      pairAddress: pos.pairAddress,
      dexId: pos.dexId,
      openedAt: pos.openedAt,
      closedAt: now,
      entryPrice: pos.entryPrice,
      exitPrice: f.fill,
      costUsd: pos.costUsd,
      proceedsUsd: roundMoney(proceeds),
      pnlUsd: roundMoney(totalPnl),
      pnlPct: pos.costUsd > 0 ? Math.round((totalPnl / pos.costUsd) * 10000) / 100 : 0,
      feesUsd: Math.round(((pos.entryFeeUsd ?? 0) + mp.exitFeesUsd + f.fee) * 10000) / 10000,
      exitType: eventType,
      note: mp.note,
      exitNote: note,
      partials: mp.partials,
      holdMs: now - pos.openedAt,
    };
    this.state.grokJournal = [...(this.state.grokJournal ?? []), rec].slice(-500);
    this.dirty = true;
    return { action: "close", exitType: eventType, symbol: pos.symbol, fillPrice: f.fill, proceedsUsd: roundMoney(f.net), pnlUsd: roundMoney(totalPnl), feeUsd: f.fee, trade: rec };
  }

  /** Hard safety stop / take-profit / trailing set per manual order; runs on every tick. */
  private manageManualSafety(): void {
    const pos = this.state.position;
    if (!pos || pos.strategy !== "grok-manual" || !pos.manual || !(this.lastPrice > 0)) return;
    if (this.candidate && this.candidate.pairAddress !== pos.pairAddress) return;
    // Exits only on a confirmed price that belongs to this position's pair and is recent.
    if (this.lastPricePair !== pos.pairAddress) return;
    if (!(this.lastPriceConfirmedAt > 0) || Date.now() - this.lastPriceConfirmedAt > PRICE_CONFIRMED_MAX_AGE_MS) return;
    if (this.dexRef && this.dexRef.pair === pos.pairAddress && !checkTick(pos.pairAddress, this.lastPrice, this.dexRef, Date.now()).ok) return;
    const mp = pos.manual;
    const price = this.lastPrice;
    pos.peakPrice = Math.max(pos.peakPrice, price);
    if (mp.trailPct != null && pos.peakPrice > pos.entryPrice) {
      pos.trailPrice = pos.peakPrice * (1 - mp.trailPct / 100);
    }
    let type: DeskEvent["type"] | null = null;
    let side: "STOP" | "TRAIL" | "SELL" = "SELL";
    let label = "";
    if (price <= pos.stopPrice) {
      type = "stop_exit";
      side = "STOP";
      label = "Safety stop -" + mp.stopPct + "% hit:";
    } else if (mp.takeProfitPrice != null && price >= mp.takeProfitPrice) {
      type = "tp2_exit";
      label = "Safety take-profit +" + mp.takeProfitPct + "% hit:";
    } else if (pos.trailPrice != null && price <= pos.trailPrice && (!mp.takeProfitPrice || pos.trailPrice > pos.entryPrice * 0)) {
      type = "trail_exit";
      side = "TRAIL";
      label = "Safety trailing stop " + mp.trailPct + "% hit:";
    }
    if (!type) return;
    this.closeManual(pos, price, type, side, "", label + " SELL");
    this.scheduleChangeSave();
  }

  grokJournal(since: number): Record<string, unknown> {
    const all = this.state.grokJournal ?? [];
    const trades = all.filter((t) => t.closedAt > since);
    const wins = trades.filter((t) => t.pnlUsd > 0).length;
    const pnl = trades.reduce((s, t) => s + t.pnlUsd, 0);
    return {
      ok: true,
      since,
      serverTime: Date.now(),
      mode: this.isManual() ? "manual" : "auto",
      wallet: { cash: roundMoney(this.state.cash), equity: roundMoney(this.equity()), netPnl: roundMoney(this.equity() - START_EQUITY) },
      openPosition: this.grokPositionView(),
      summary: {
        closedTrades: trades.length,
        wins,
        losses: trades.filter((t) => t.pnlUsd < 0).length,
        winRatePct: trades.length ? Math.round((wins / trades.length) * 1000) / 10 : 0,
        pnlUsd: roundMoney(pnl),
        feesUsd: Math.round(trades.reduce((s, t) => s + t.feesUsd, 0) * 10000) / 10000,
      },
      trades,
    };
  }

  private persistable(): PersistedState {
    return {
      startedAt: this.state.startedAt,
      paused: this.state.paused,
      cash: this.state.cash,
      scanned: this.state.scanned,
      vetoes: this.state.vetoes,
      entries: this.state.entries,
      exits: this.state.exits,
      position: this.state.position,
      trades: this.state.trades.slice(-200),
      flows: this.state.flows.slice(-200),
      logs: this.state.logs.slice(-300),
      events: this.state.events.slice(-240),
      tags: this.state.tags.slice(0, 30),
      stoppedSymbols: this.state.stoppedSymbols,
      recentSymbols: this.state.recentSymbols,
      realizedPnl: this.state.realizedPnl,
      totalFeesUsd: this.state.totalFeesUsd,
      dailyDate: this.state.dailyDate,
      dailyStartEquity: this.state.dailyStartEquity,
      dailyRealizedPnl: this.state.dailyRealizedPnl,
      consecutiveLosses: this.state.consecutiveLosses,
      peakEquity: this.state.peakEquity,
      maxDrawdownPct: this.state.maxDrawdownPct,
      emergencyMode: this.state.emergencyMode,
      executedIds: [...this.executedIds].slice(-200),
      cooldownUntil: this.state.cooldownUntil,
      migrations: this.state.migrations,
      archive: this.state.archive,
      mode: this.state.mode,
      grokJournal: (this.state.grokJournal ?? []).slice(-500),
    };
  }

  private async flush(): Promise<void> {
    if (this.saving) {
      this.resaveRequested = true;
      return;
    }
    this.saving = true;
    try {
      this.dirty = false;
      const ok = await this.store.save(this.persistable());
      if (!ok) this.dirty = true;
    } finally {
      this.saving = false;
      if (this.resaveRequested && !this.shuttingDown) {
        this.resaveRequested = false;
        this.scheduleChangeSave();
      }
    }
  }

  /** Debounced save shortly after a state change (entry/exit/half/veto/pause...). */
  private scheduleChangeSave(): void {
    if (this.shuttingDown || this.changeSaveTimer) return;
    this.changeSaveTimer = setTimeout(() => {
      this.changeSaveTimer = null;
      void this.flush();
    }, 750);
  }

  persistenceStatus(): PersistenceStatus {
    return this.store.status();
  }

  /** Graceful shutdown: stop timers and flush the latest state before exit. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.saveTimer) clearInterval(this.saveTimer);
    if (this.changeSaveTimer) clearTimeout(this.changeSaveTimer);
    const deadline = Date.now() + 5000;
    while ((this.busy || this.saving) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.state) {
      const ok = await this.store.save(this.persistable());
      console.log("[persist] Shutdown flush to " + this.store.backend + " " + (ok ? "ok" : "FAILED"));
    }
    await this.store.close();
  }

  private broadcast(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastBroadcast < 180) return;
    this.lastBroadcast = now;
    const snap = this.snapshot();
    for (const listener of this.listeners) listener(snap);
  }
}
