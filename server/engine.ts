import { MarketFeed, type OhlcvCandle } from "./market.ts";
import { hostCooling } from "./http.ts";
import { StateStore, defaultState, type PersistenceStatus } from "./persist.ts";
import type {
  AgentId,
  BookLevel,
  Candidate,
  CheckStatus,
  DeskEvent,
  DeskSnapshot,
  Flight,
  FlowRecord,
  LogLine,
  MarketTrade,
  PersistedState,
  Phase,
  Position,
  PreflightCheck,
  Tag,
  TradeRecord,
} from "./types.ts";

const START_EQUITY = 100;
const MAX_TRADE_FRACTION = 0.2;
const MIN_LIQUIDITY_MULT = 15;
const MAX_TOP10 = 18;
const STOP_PCT = 0.12;
const HALF_TARGET = 1;
const TRAIL_PCT = 0.18;
const TICK_MS = 500;
const PRICE_POLL_MS = 3500;
const TRADE_POLL_MS = 7000;
const RULES = [
  "01 / Max 20% of current wallet per trade, pool liquidity at least 15x entry size, top 10 wallets under 18%",
  "02 / Automatic -12% stop on every position, no averaging down or revenge entries",
  "03 / Sell half at +100%, trail remaining tokens by 18% and roll realized profits into next position",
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
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export class DeskEngine {
  private state!: PersistedState;
  private market = new MarketFeed();
  private phase: Phase = "idle";
  private phaseAt = Date.now();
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

  async start(): Promise<void> {
    // Load persisted state BEFORE any trading starts (Postgres when DATABASE_URL is set, else local file).
    const saved = await this.store.load();
    this.state = saved ?? defaultState();
    if (saved) {
      console.log(
        `[persist] Restored state from ${this.store.backend}: cash $${this.state.cash.toFixed(2)}, ` +
          `position ${this.state.position ? this.state.position.symbol : "none"}, trades ${this.state.trades.length}`,
      );
    } else {
      console.log(`[persist] No saved state in ${this.store.backend}; starting fresh $100 wallet.`);
    }
    this.state.paused = false;
    if (this.state.position && !this.state.position.pairAddress) {
      this.state.position.pairAddress = this.state.position.address;
      this.state.position.dexId = this.state.position.dexId || "solana";
    }
    if (this.state.position) {
      this.candidate = {
        symbol: this.state.position.symbol,
        name: this.state.position.name,
        address: this.state.position.address,
        pairAddress: this.state.position.pairAddress,
        dexId: this.state.position.dexId,
        priceUsd: this.state.position.entryPrice,
        liquidityUsd: 0,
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
      this.openPrice = this.state.position.entryPrice;
      this.prices = [this.lastPrice];
      this.phase = this.state.position.halved ? "trail" : "hold";
      this.phaseAt = Date.now();
      this.armMonitorFlights();
      this.log("CHIEF", `Restored open ${this.state.position.symbol} paper position. Waiting for live price.`);
      void this.hydrateActiveChart();
    } else {
      this.log("SCOUT", "Live Solana scan loop started. Paper engine marks only real DEX prices.");
    }
    await this.market.refreshUniverse(true);
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    // Periodic save (~5s) so slow-moving fields (peak/trail price, logs) are persisted too.
    this.saveTimer = setInterval(() => {
      void this.flush();
    }, 5000);
    this.broadcast(true);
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
        visible: this.phase === "preflight" || this.phase === "veto" || this.phase === "approve" || this.phase === "scout",
        failed: this.phase === "veto",
        spinning: this.phase === "preflight" || this.phase === "scout",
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
        prices: this.prices.slice(),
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
          trailPrice: pos?.trailPrice ?? null,
          stopWatch: Boolean(pos),
        },
      },
      scene: {
        phase: this.phase,
        flights: this.flights.map((f) => ({ ...f })),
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
      trades: this.state.trades.slice(-40).reverse(),
      flows: this.state.flows.slice(-40).reverse(),
      rules: RULES,
    };
  }

  status() {
    const snap = this.snapshot();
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
      rules: RULES,
      paperTrading: true,
      realMarketData: true,
      persistence: this.persistenceStatus(),
    };
  }

  eventsSince(since: number): DeskEvent[] {
    return this.state.events.filter((event) => event.ts > since);
  }

  setPaused(paused: boolean): void {
    this.state.paused = paused;
    this.log("CHIEF", paused ? "Desk paused. Live market tape stays on." : "Desk resumed. Live scan loop active.");
    this.dirty = true;
    this.broadcast(true);
  }

  requestCheck(): void {
    this.forceCheck = true;
    this.log("CHIEF", "Manual CHECK requested. Live preflight queue armed.");
    this.broadcast(true);
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.market.refreshUniverse();
      await this.refreshActiveMarket();
      this.noteFeed();
      if (!this.state.paused) await this.advancePhase();
      this.broadcast(false);
      if (this.dirty) this.scheduleChangeSave();
    } catch (err) {
      this.log("JOURNAL", `Engine tick recovered: ${err instanceof Error ? err.message : "unknown"}`);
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
        if (rpcCandles.length > candles.length) candles = rpcCandles;
      }
      if (this.candidate?.pairAddress !== pair) return;
      if (candles.length > 0) {
        this.chartCandles = candles.map((c) => ({ ...c }));
        this.chartCandlesPair = pair;
        const history = candles.map((c) => c.c);
        const live = this.lastPrice > 0 ? [this.lastPrice] : [];
        this.prices = [...history, ...live].slice(-240);
        if (!(this.lastPrice > 0)) this.lastPrice = history[history.length - 1];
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
      try {
        const updated = await this.market.refreshPair(this.candidate);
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
        if (updated.priceUsd > 0) this.applyLivePrice(updated.priceUsd);
      } catch (err) {
        this.log("SIGNAL", err instanceof Error ? err.message : "Live price refresh failed");
      }
    }
    if (now - this.tradePollAt >= TRADE_POLL_MS) {
      this.tradePollAt = now;
      try {
        const loaded = await this.market.loadPoolTrades(
          this.candidate.pairAddress,
          this.candidate.address,
          this.candidate.priceUsd,
        );
        const trades = loaded.trades;
        if (trades.length > 0) {
          this.marketTrades = trades;
          this.tradesSource = loaded.source;
          const latest = trades[0];
          if (latest?.price > 0 && now - this.pricePollAt < 1500) this.applyLivePrice(latest.price);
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
      const pair = this.candidate.pairAddress;
      try {
        const res = await this.market.loadReserves(this.candidate);
        if (res && this.candidate?.pairAddress === pair) {
          this.reserves = res;
          this.reservesPair = pair;
          this.rebuildAmmDepth();
        }
      } catch {
        // keep last real reserves
      }
    }
    if (this.reservesPair === this.candidate.pairAddress) this.rebuildAmmDepth();
  }

  private applyLivePrice(price: number): void {
    if (!(price > 0)) return;
    this.lastPrice = price;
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
        if (elapsed > 1400) await this.beginPreflight();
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
    this.state.scanned += 1;
    this.state.recentSymbols.push(picked.symbol);
    this.state.recentSymbols = this.state.recentSymbols.slice(-40);
    this.openPrice = picked.priceUsd;
    this.lastPrice = picked.priceUsd;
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
      { id: "authority", label: "Permissions / Authority check", status: "pending" },
      { id: "flow", label: "Detecting flow", status: "pending" },
      { id: "liquidity", label: "Liquidity >= 15x", status: "pending" },
      { id: "top10", label: "Top 10 wallets < 18%", status: "pending" },
    ];
    this.pushTag(picked.symbol, `${picked.symbol} SCAN`, "scan");
    this.setPhase("scout");
    this.fly("SCOUT", 0.22, 0.28, "radar");
    this.fly("SIGNAL", 0.74, 0.24, "radio");
    this.fly("TOKEN", 0.5, 0.16, "pulse");
    this.log("SCOUT", `Scanning live ${picked.symbol}/SOL on ${picked.dexId} via ${picked.source}.`);
    this.log(
      "SIGNAL",
      `Live ${picked.symbol}: px ${this.fmtPrice(picked.priceUsd)}, liq $${Math.round(picked.liquidityUsd).toLocaleString()}, vol24h $${Math.round(picked.volumeH24).toLocaleString()}.`,
    );
    if (picked.volumeH1 > 20000 || Math.abs(picked.priceChangeM5) > 8) {
      this.fly("SHILL", 0.8, 0.42, "megaphone");
      this.log("SHILL", `${picked.symbol} live volume/price spike: m5 ${picked.priceChangeM5.toFixed(2)}%, h1 vol $${Math.round(picked.volumeH1).toLocaleString()}.`);
    }
    this.dirty = true;
    void this.hydrateActiveChart();
    void this.refreshActiveMarket();
    void this.market.loadRisk(picked).then((risked) => {
      if (this.candidate?.pairAddress === risked.pairAddress) {
        this.candidate = { ...this.candidate, ...risked };
        this.riskReady = true;
      }
    });
  }

  private async beginPreflight(): Promise<void> {
    this.setPhase("preflight");
    this.fly("WHALE", 0.3, 0.46, "cluster");
    this.fly("RISK", 0.62, 0.34, "shield");
    if (this.candidate && (!this.riskReady || !this.candidate.authorityKnown || !this.candidate.top10Known)) {
      let risked = await this.market.loadRisk(this.candidate);
      if (!risked.authorityKnown || !risked.top10Known) {
        await new Promise((resolve) => setTimeout(resolve, 800));
        risked = await this.market.loadRisk(this.candidate);
      }
      if (this.candidate?.pairAddress === risked.pairAddress) {
        this.candidate = { ...this.candidate, ...risked };
        this.riskReady = risked.authorityKnown && risked.top10Known;
      }
    }
    const top = this.candidate?.top10Known ? `${this.candidate.top10Pct.toFixed(2)}%` : "pending real holder data";
    this.log("WHALE", `On-chain top-10 ${top} on ${this.candidate?.symbol} via ${this.candidate?.riskSource}.`);
    this.log("RISK", "Preflight HUD live. Real authority, liquidity, concentration.");
  }

  private stepPreflight(elapsed: number): void {
    if (!this.riskReady && elapsed < 8000) {
      const idx = Math.min(3, Math.floor(elapsed / 700));
      for (let i = 0; i < this.checks.length; i += 1) {
        this.checks[i].status = i < idx ? "run" : i === idx ? "run" : "pending";
      }
      return;
    }
    const idx = Math.min(3, Math.floor(elapsed / 700));
    for (let i = 0; i < this.checks.length; i += 1) {
      if (i < idx) this.checks[i].status = this.evaluateCheck(this.checks[i].id) ? "pass" : "fail";
      else if (i === idx) this.checks[i].status = "run";
      else this.checks[i].status = "pending";
    }
    if (elapsed < 3000) return;
    for (const check of this.checks) {
      check.status = this.evaluateCheck(check.id) ? "pass" : "fail";
    }
    const failed = this.checks.some((c) => c.status === "fail") || !this.passesRisk();
    if (failed) this.rejectCandidate();
    else this.approveCandidate();
  }

  private evaluateCheck(id: string): boolean {
    const c = this.candidate;
    if (!c) return false;
    const equity = this.equity();
    const entrySize = Math.min(this.state.cash, equity * MAX_TRADE_FRACTION);
    if (id === "authority") return c.authorityKnown && !c.mintAuthority && !c.freezeAuthority;
    if (id === "flow") return c.priceUsd > 0 && c.liquidityUsd > 0;
    if (id === "liquidity") return c.liquidityUsd >= entrySize * MIN_LIQUIDITY_MULT;
    if (id === "top10") return c.top10Known && c.clusterKnown && c.top10Pct < MAX_TOP10 && !c.mixerCluster;
    return false;
  }

  private passesRisk(): boolean {
    const c = this.candidate;
    if (!c) return false;
    if (this.state.position) return false;
    if (this.state.stoppedSymbols.includes(c.symbol) || this.state.stoppedSymbols.includes(c.address)) return false;
    const equity = this.equity();
    const entrySize = Math.min(this.state.cash, equity * MAX_TRADE_FRACTION);
    if (entrySize < 1) return false;
    if (!c.authorityKnown || c.mintAuthority || c.freezeAuthority) return false;
    if (!(c.priceUsd > 0) || c.liquidityUsd < entrySize * MIN_LIQUIDITY_MULT) return false;
    if (!c.top10Known || !c.clusterKnown || c.top10Pct >= MAX_TOP10 || c.mixerCluster) return false;
    if (this.market.feedStatus().rateLimited && Date.now() - (this.market.lastRealTickAt ?? 0) > 30000) return false;
    return true;
  }

  private rejectCandidate(): void {
    const c = this.candidate;
    if (!c) return;
    this.state.vetoes += 1;
    this.vetoStamp = true;
    this.hudFlash = true;
    this.setPhase("veto");
    this.fly("RISK", 0.5, 0.38, "veto");
    this.fly("RUG", 0.28, 0.62, "rug");
    this.fly("JOURNAL", 0.78, 0.58, "note");
    this.fly("DISPATCH", 0.18, 0.2, "notify");
    const reason = this.vetoReason(c);
    this.pushTag(c.symbol, `${c.symbol} BLOCKED`, "blocked");
    this.log("RISK", `VETO ${c.symbol}: ${reason}`);
    this.log("RUG", `${c.symbol} blocked. Chart continues on live prints only.`);
    this.log("JOURNAL", `Logged veto on ${c.symbol}.`);
    this.log("DISPATCH", `Notification queued: Risk veto ${c.symbol}.`);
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
    this.emitEvent("veto", c.symbol, `Risk veto on ${c.symbol}: ${reason}`);
    this.dirty = true;
  }

  private vetoReason(c: Candidate): string {
    const equity = this.equity();
    const entrySize = Math.min(this.state.cash, equity * MAX_TRADE_FRACTION);
    if (this.state.stoppedSymbols.includes(c.symbol) || this.state.stoppedSymbols.includes(c.address)) {
      return "revenge re-entry blocked after stop";
    }
    if (!c.authorityKnown) return "mint/freeze authority unread from chain";
    if (c.mintAuthority) return "mint authority still live";
    if (c.freezeAuthority) return "freeze authority still live";
    if (c.liquidityUsd < entrySize * MIN_LIQUIDITY_MULT) {
      return `liquidity $${c.liquidityUsd.toFixed(0)} < 15x entry ($${(entrySize * MIN_LIQUIDITY_MULT).toFixed(0)})`;
    }
    if (!c.top10Known) return "top-10 holder data unavailable";
    if (c.top10Pct >= MAX_TOP10) return `top 10 wallets ${c.top10Pct.toFixed(2)}% >= 18%`;
    if (!c.clusterKnown) return "cluster/insider data unavailable";
    if (c.mixerCluster) return "linked insider / mixer cluster detected";
    if (!(c.priceUsd > 0)) return "no live price";
    return "risk rule failed";
  }

  private approveCandidate(): void {
    const c = this.candidate;
    if (!c) return;
    this.setPhase("approve");
    this.fly("CHIEF", 0.5, 0.3, "approve");
    this.fly("SNIPER", 0.68, 0.48, "crosshair");
    this.log("CHIEF", `${c.symbol} cleared on live checks. Size capped at 20% of wallet.`);
    this.log("SNIPER", `Crosshair locked on live ${c.symbol} entry.`);
  }

  private enterPosition(): void {
    const c = this.candidate;
    if (!c || this.state.position) {
      this.setPhase("cooldown");
      return;
    }
    if (!this.passesRisk() || !(this.lastPrice > 0)) {
      this.rejectCandidate();
      return;
    }
    const equity = this.equity();
    const sizeUsd = roundMoney(Math.min(this.state.cash, equity * MAX_TRADE_FRACTION));
    if (sizeUsd < 1) {
      this.setPhase("cooldown");
      return;
    }
    const qty = sizeUsd / this.lastPrice;
    this.state.cash = roundMoney(this.state.cash - sizeUsd);
    const position: Position = {
      symbol: c.symbol,
      name: c.name,
      address: c.address,
      pairAddress: c.pairAddress,
      dexId: c.dexId,
      entryPrice: this.lastPrice,
      qty,
      remainingQty: qty,
      costUsd: sizeUsd,
      remainingCostUsd: sizeUsd,
      stopPrice: this.lastPrice * (1 - STOP_PCT),
      halfPrice: this.lastPrice * (1 + HALF_TARGET),
      halved: false,
      peakPrice: this.lastPrice,
      trailPrice: null,
      openedAt: Date.now(),
      entryIndex: Math.max(0, this.prices.length - 1),
    };
    this.state.position = position;
    this.state.entries += 1;
    this.setPhase("entry");
    this.fly("SNIPER", 0.7, 0.5, "entry");
    this.fly("EXIT", 0.34, 0.4, "watch");
    this.fly("JOURNAL", 0.82, 0.62, "note");
    this.pushTag(c.symbol, `${c.symbol} ENTRY`, "entry");
    this.log("SNIPER", `PAPER ENTRY ${c.symbol} $${sizeUsd.toFixed(2)} @ live ${this.fmtPrice(this.lastPrice)}. STOP -12% armed.`);
    this.log("EXIT", `STOP WATCH live on ${c.symbol}. Half-sell at +100%.`);
    this.log("JOURNAL", `Opened ${c.symbol} with ${sizeUsd.toFixed(2)} USD against live DEX price.`);
    this.state.trades.push({
      id: uid("buy"),
      ts: Date.now(),
      symbol: c.symbol,
      side: "BUY",
      price: this.lastPrice,
      sizeUsd,
      qty,
      pnlUsd: 0,
      reason: "Rule 01 paper entry at live price",
    });
    this.pushFlow("BUY", c.symbol, -sizeUsd, `Opened ${c.symbol} at live price`);
    this.emitEvent("entry", c.symbol, `Paper entry ${c.symbol} $${sizeUsd.toFixed(2)} at live ${this.fmtPrice(this.lastPrice)}`);
    this.dirty = true;
  }

  private managePosition(): void {
    const pos = this.state.position;
    if (!pos || !(this.lastPrice > 0)) return;
    const price = this.lastPrice;
    pos.peakPrice = Math.max(pos.peakPrice, price);
    if (!pos.halved && price <= pos.stopPrice) {
      this.closePosition("STOP", "stop_exit", `STOP -12% hit on ${pos.symbol} at live ${this.fmtPrice(price)}`);
      return;
    }
    if (!pos.halved && price >= pos.halfPrice) {
      this.halfExit();
      return;
    }
    if (pos.halved) {
      const nextTrail = pos.peakPrice * (1 - TRAIL_PCT);
      pos.trailPrice = pos.trailPrice == null ? nextTrail : Math.max(pos.trailPrice, nextTrail);
      if (price <= (pos.trailPrice ?? 0)) {
        this.closePosition("TRAIL", "trail_exit", `TRAIL -18% exit on ${pos.symbol} at live ${this.fmtPrice(price)}`);
      }
    }
  }

  private halfExit(): void {
    const pos = this.state.position;
    if (!pos || pos.halved) return;
    const sellQty = pos.remainingQty / 2;
    const proceeds = sellQty * this.lastPrice;
    const costHalf = pos.remainingCostUsd / 2;
    const pnl = proceeds - costHalf;
    pos.halved = true;
    pos.remainingQty -= sellQty;
    pos.remainingCostUsd -= costHalf;
    pos.trailPrice = pos.peakPrice * (1 - TRAIL_PCT);
    this.state.cash = roundMoney(this.state.cash + proceeds);
    this.particles = true;
    this.setPhase("half");
    this.fly("EXIT", 0.58, 0.36, "half");
    this.fly("DISPATCH", 0.2, 0.22, "notify");
    this.fly("JOURNAL", 0.8, 0.6, "note");
    this.log("EXIT", `SELL 50% @ +100% on ${pos.symbol} at live ${this.fmtPrice(this.lastPrice)}. Realized ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}.`);
    this.log("EXIT", `TRAIL -18% ratcheting from peak ${this.fmtPrice(pos.peakPrice)}.`);
    this.state.trades.push({
      id: uid("half"),
      ts: Date.now(),
      symbol: pos.symbol,
      side: "HALF",
      price: this.lastPrice,
      sizeUsd: proceeds,
      qty: sellQty,
      pnlUsd: pnl,
      reason: "Sell half at +100% on live price",
    });
    this.pushFlow("HALF", pos.symbol, proceeds, "Half profit rolled into wallet");
    this.emitEvent("half_exit", pos.symbol, `Sold 50% of ${pos.symbol} at +100%`, pnl);
    this.dirty = true;
  }

  private closePosition(side: "STOP" | "TRAIL", eventType: "stop_exit" | "trail_exit", message: string): void {
    const pos = this.state.position;
    if (!pos) return;
    const proceeds = pos.remainingQty * this.lastPrice;
    const pnl = proceeds - pos.remainingCostUsd;
    this.state.cash = roundMoney(this.state.cash + proceeds);
    this.state.position = null;
    this.state.exits += 1;
    this.soldIndex = Math.max(0, this.prices.length - 1);
    this.soldMarker = true;
    this.particles = side === "TRAIL";
    this.setPhase("exit");
    this.fly("EXIT", 0.55, 0.4, "sold");
    this.fly("DISPATCH", 0.18, 0.2, "notify");
    this.fly("JOURNAL", 0.8, 0.58, "note");
    if (side === "STOP") {
      this.state.stoppedSymbols.push(pos.symbol, pos.address);
      this.state.stoppedSymbols = [...new Set(this.state.stoppedSymbols)].slice(-120);
      this.pushTag(pos.symbol, `${pos.symbol} STOPPED`, "stopped");
      this.fly("WAIT", 0.4, 0.7, "cooldown");
      this.fly("RUG", 0.26, 0.58, "rug");
      this.log("WAIT", `${pos.symbol} stopped. No revenge re-entry.`);
    } else {
      this.pushTag(pos.symbol, `${pos.symbol} SOLD`, "sold");
    }
    this.log("EXIT", `${message}. Proceeds $${proceeds.toFixed(2)}, PnL ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)}.`);
    this.log("CHIEF", `Realized PnL rolled into paper wallet. Equity $${this.equity().toFixed(2)}.`);
    this.state.trades.push({
      id: uid(side.toLowerCase()),
      ts: Date.now(),
      symbol: pos.symbol,
      side,
      price: this.lastPrice,
      sizeUsd: proceeds,
      qty: pos.remainingQty,
      pnlUsd: pnl,
      reason: message,
    });
    this.pushFlow(side, pos.symbol, proceeds, message);
    this.emitEvent(eventType, pos.symbol, message, pnl);
    this.dirty = true;
  }

  private beginCooldown(reason: string): void {
    this.setPhase("cooldown");
    this.vetoStamp = reason === "veto";
    this.hudFlash = false;
    this.particles = false;
    this.parkAgents();
    this.fly("WAIT", 0.5, 0.78, "cooldown");
    this.log("WAIT", reason === "veto" ? "Cooldown after veto. Next live scan queued." : "Position closed. Scanning next live pair.");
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

  private rebuildBookFromTrades(trades: MarketTrade[]): void {
    const sells = trades.filter((t) => t.side === "sell").slice(0, 8);
    const buys = trades.filter((t) => t.side === "buy").slice(0, 8);
    let askDepth = 0;
    let bidDepth = 0;
    const asks = sells
      .slice()
      .reverse()
      .map((trade) => {
        askDepth += trade.sizeUsd;
        return { price: trade.price, size: trade.sizeUsd, depth: askDepth };
      })
      .reverse();
    const bids = buys.map((trade) => {
      bidDepth += trade.sizeUsd;
      return { price: trade.price, size: trade.sizeUsd, depth: bidDepth };
    });
    const maxDepth = Math.max(askDepth, bidDepth, 1);
    this.asks = asks.map((row) => ({ ...row, depth: row.depth / maxDepth }));
    this.bids = bids.map((row) => ({ ...row, depth: row.depth / maxDepth }));
  }

  private checklist(): DeskSnapshot["checklist"] {
    const statusOf = (id: string): CheckStatus => this.checks.find((c) => c.id === id)?.status ?? "pending";
    if (this.state.position && this.checks.length === 0) {
      return {
        authority: "pass",
        liquidity: "pass",
        top10: "pass",
        monitor: this.state.paused ? "Paused" : "Monitoring",
      };
    }
    let monitor = "Standby";
    if (this.state.paused) monitor = "Paused";
    else if (this.market.feedStatus().rateLimited) monitor = "Rate limited — retrying real feed";
    else if (this.phase === "preflight" || this.phase === "scout") monitor = "Buy - CHECK";
    else if (this.state.position) monitor = "Monitoring";
    else if (this.phase === "veto") monitor = "Vetoed";
    else if (!this.candidate) monitor = this.market.feedStatus().status;
    return {
      authority: statusOf("authority"),
      liquidity: statusOf("liquidity"),
      top10: statusOf("top10"),
      monitor,
    };
  }

  private equity(): number {
    const pos = this.state.position;
    const mark = pos && this.lastPrice > 0 ? pos.remainingQty * this.lastPrice : 0;
    return this.state.cash + mark;
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    this.phaseAt = Date.now();
  }

  private fly(agent: AgentId, x: number, y: number, effect: string | null): void {
    this.flights = this.flights.map((f) => (f.agent === agent ? { agent, mode: "fly", x, y, effect } : f));
  }

  private parkAgents(): void {
    this.flights = AGENTS.map((agent) => ({ agent, mode: "desk", x: 0.5, y: 0.86, effect: null }));
  }

  private armMonitorFlights(): void {
    this.parkAgents();
    this.fly("EXIT", 0.62, 0.42, "watch");
    this.fly("TOKEN", 0.48, 0.18, "pulse");
  }

  private log(agent: string, action: string): void {
    const line: LogLine = { ts: Date.now(), agent, action };
    this.state.logs.push(line);
    if (this.state.logs.length > 400) this.state.logs = this.state.logs.slice(-300);
  }

  private pushTag(symbol: string, label: string, kind: Tag["kind"]): void {
    this.state.tags.unshift({ symbol, label, kind, ts: Date.now() });
    this.state.tags = this.state.tags.slice(0, 30);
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
    // Wait for an in-flight tick/save to finish so the final snapshot is the latest.
    const deadline = Date.now() + 5000;
    while ((this.busy || this.saving) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.state) {
      const ok = await this.store.save(this.persistable());
      console.log(`[persist] Shutdown flush to ${this.store.backend} ${ok ? "ok" : "FAILED"}`);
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
