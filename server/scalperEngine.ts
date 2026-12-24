import {
  INSTRUMENTS,
  INSTRUMENT_MAP,
  computeMarginUsd,
  computePnlUsd,
  isTickFreshForTrading,
  kuwaitDateStr,
  kuwaitTimeStr,
  usdPerPriceUnit,
} from "./scalperGuard.ts";
import { ScalperFeed } from "./scalperFeed.ts";
import { ScalperStore, defaultScalperState } from "./scalperPersist.ts";
import {
  SCALP_BREAKEVEN_LOCK_USD,
  SCALP_BREAKEVEN_TRIGGER_USD,
  SCALP_MAX_HOLD_SEC,
  SCALP_STOP_USD,
  SCALP_TARGET_USD,
  computeEma,
  runAnalystScan,
} from "./scalperStrategy.ts";
import { RANGE_MAX_HOLD_SEC, liveBreakout, planRangeTrade, zoneSignal, closedCandles, type DetectedRange } from "./scalperRange.ts";
import type { RangeContext } from "./scalperStrategy.ts";
import type {
  AnalystProposal,
  ScalpClosedTrade,
  ScalpEvent,
  ScalpLog,
  ScalpPosition,
  ScalperPersistedState,
  ScalperSnapshot,
  SymbolScanRow,
} from "./scalperTypes.ts";

const TICK_MS = 1000;
const SAVE_MS = 5000;
const POST_CLOSE_DELAY_MS = 3000;
const SYMBOL_COOLDOWN_MS = 15_000;
const DAILY_PROFIT_TARGET_USD = 32;

const RULES_FR = [
  "01 / Prix 100% réels : Flux temps réel TradingView WS (OANDA / Pepperstone) + Swissquote BBO (Or & Forex). Zéro simulation.",
  "02 / Duo d'agents : EXÉCUTEUR gère le trade actif pendant qu'ANALYSTE prépare en continu le prochain signal BUY/SELL.",
  "03 / Scalping RANGE uniquement : trade seulement les marchés en range (va-et-vient). ACHAT dans les 20 % bas du range avec rejet, VENTE dans les 20 % hauts avec rejet. Aucune entrée au milieu, en tendance ou après cassure.",
  "03b / Sorties range : TP au milieu du range (≈ +1,50–2,00 $ grâce à la taille de lot) · SL juste hors du bord joué + tampon ATR + spread · Break-even à +1,10 $ · Sortie temps 5 min · CASSURE : dès qu'un prix en direct dépasse le haut ou le bas du range + tampon, la position est fermée immédiatement (gain ou perte) et le symbole est bloqué jusqu'à un nouveau range.",
  "04 / Règles de Mol : Arrêt automatique à +32,00 $ de profit par jour (heure Koweït UTC+3), reprise le lendemain. Aucune limite de perte journalière.",
  "05 / Garde-fou : Rejet des ticks aberrants (>1,5 % en <10 s ou écart >0,5 % vs Swissquote) et blocage des marchés fermés/figés.",
];

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export class ScalperEngine {
  private store = new ScalperStore();
  private feed: ScalperFeed;
  private state: ScalperPersistedState = defaultScalperState();
  private listeners = new Set<(snap: ScalperSnapshot) => void>();

  private tickTimer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private lastCloseAt = 0;
  private lastBroadcastAt = 0;
  private selectedSymbol = "XAUUSD";
  private userSelectedSymbol = false;

  private scanRows: SymbolScanRow[] = [];
  private nextProposal: AnalystProposal | null = null;
  private symbolCooldowns = new Map<string, number>();
  private lastPhase: ScalperSnapshot["scene"]["phase"] = "scan";
  /** Range currently tracked per symbol (for breakout invalidation). */
  private trackedRanges = new Map<string, DetectedRange>();

  constructor() {
    this.feed = new ScalperFeed((symbol, reason) => {
      this.log("FLUX", `Garde-fou ${symbol} : tick rejeté (${reason})`);
    });
  }

  async start(): Promise<void> {
    const { state, migrated } = await this.store.load();
    this.state = state;
    for (const [sym, r] of Object.entries((this.state.trackedRanges ?? {}) as Record<string, DetectedRange>)) {
      if (r && typeof r.top === "number") this.trackedRanges.set(sym, r);
    }
    this.rollKuwaitDayIfNeeded();
    if (migrated) {
      await this.store.save(this.state);
      console.log("[scalper] One-shot migration applied: wallet reset to $100.00, memecoin history archived.");
    }
    this.feed.start();
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.saveTimer = setInterval(() => {
      if (this.dirty) {
        this.dirty = false;
        this.state.trackedRanges = Object.fromEntries(this.trackedRanges);
        void this.store.save(this.state);
      }
    }, SAVE_MS);
    this.tick();
  }

  async shutdown(): Promise<void> {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.saveTimer) clearInterval(this.saveTimer);
    this.feed.stop();
    await this.store.save(this.state);
    await this.store.close();
  }

  onUpdate(cb: (snap: ScalperSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  setPaused(paused: boolean): void {
    this.state.paused = paused;
    this.log("EXÉCUTEUR", paused ? "Scalping mis en pause manuellement." : "Scalping repris en direct.");
    this.dirty = true;
    this.broadcast(true);
  }

  selectSymbol(symbol: string): void {
    if (INSTRUMENT_MAP.has(symbol)) {
      this.selectedSymbol = symbol;
      this.userSelectedSymbol = true;
      this.broadcast(true);
    }
  }

  requestScan(): void {
    this.tick();
    this.broadcast(true);
  }

  eventsSince(sinceMs: number): ScalpEvent[] {
    return this.state.events.filter((e) => e.ts > sinceMs);
  }

  summary(hours = 1): Record<string, unknown> {
    const now = Date.now();
    const h = Math.max(0.1, Math.min(168, hours));
    const cutoff = now - h * 3600_000;
    const recent = this.state.trades.filter((t) => t.closedAt >= cutoff);
    const wins = recent.filter((t) => t.pnlUsd > 0).length;
    const losses = recent.filter((t) => t.pnlUsd < 0).length;
    const pnl = round2(recent.reduce((s, t) => s + t.pnlUsd, 0));
    return {
      ok: true,
      windowHours: h,
      kuwaitDate: this.state.dailyKuwaitDate,
      kuwaitTime: kuwaitTimeStr(now),
      tradesCount: recent.length,
      wins,
      losses,
      winRatePct: recent.length ? Math.round((wins / recent.length) * 1000) / 10 : 0,
      pnlUsd: pnl,
      dailyPnlUsd: round2(this.state.dailyRealizedPnl),
      dailyTargetUsd: DAILY_PROFIT_TARGET_USD,
      dailyTargetReached: this.state.dailyTargetReached,
      equity: this.equity(),
      openPosition: this.state.position
        ? { symbol: this.state.position.symbol, direction: this.state.position.direction, pnlUsd: this.state.position.pnlUsd }
        : null,
      latestTrades: recent.slice(-5),
    };
  }

  status(): Record<string, unknown> {
    const snap = this.snapshot();
    return {
      name: "Sonfack Desk",
      subtitle: "Scalper MT5",
      engineType: "mt5-scalper",
      live: true,
      paused: this.state.paused,
      kuwaitDate: snap.kuwaitDate,
      kuwaitTime: snap.kuwaitTime,
      walletEquity: snap.wallet.equity,
      cash: snap.wallet.cash,
      netPnl: snap.wallet.netPnl,
      dailyPnlUsd: snap.wallet.dailyPnlUsd,
      dailyTargetUsd: snap.wallet.dailyTargetUsd,
      dailyTargetReached: snap.wallet.dailyTargetReached,
      winRatePct: snap.wallet.winRatePct,
      totalTrades: snap.wallet.totalTrades,
      activePosition: snap.position,
      nextProposal: snap.nextProposal,
      feed: snap.feed,
      persistence: this.store.status(),
      symbols: snap.symbols.map((s) => ({
        symbol: s.symbol,
        bid: s.bid,
        ask: s.ask,
        spreadUsd: s.spreadUsd,
        marketOpen: s.marketOpen,
        statusLabel: s.statusLabel,
        score: s.score,
        sourceLabel: s.sourceLabel,
      })),
    };
  }

  equity(): number {
    const unreal = this.state.position ? this.state.position.pnlUsd : 0;
    return round2(this.state.cash + unreal);
  }

  private rollKuwaitDayIfNeeded(now = Date.now()): void {
    const today = kuwaitDateStr(now);
    if (this.state.dailyKuwaitDate !== today) {
      this.state.dailyKuwaitDate = today;
      this.state.dailyStartEquity = this.equity();
      this.state.dailyRealizedPnl = 0;
      this.state.dailyTargetReached = false;
      this.log("RISQUE", `Nouveau jour Koweït (${today}) : compteur journalier remis à 0,00 $ · Objectif +${DAILY_PROFIT_TARGET_USD} $.`);
      this.dirty = true;
    }
  }

  private tick(): void {
    const now = Date.now();
    this.rollKuwaitDayIfNeeded(now);

    const rates = this.feed.getRates();

    // 1. EXECUTOR: update & manage active position if one is open
    if (this.state.position) {
      this.managePosition(rates, now);
    }

    // 2. ANALYST: continuously scan all 8 symbols in parallel and prepare the next signal
    const blocks = (this.state.rangeBlocks ??= {});
    const scan = runAnalystScan(
      (sym) => this.feed.getTick(sym),
      (sym) => this.feed.getCandles(sym),
      rates,
      this.state.position?.symbol ?? null,
      this.symbolCooldowns,
      now,
      (sym): RangeContext => ({ blockedAfter: blocks[sym]?.brokenAt ?? null, active: this.trackedRanges.get(sym) ?? null }),
    );
    for (const [sym, ev] of scan.evals) {
      if (ev.state === "RANGE" && ev.range) {
        this.trackedRanges.set(sym, ev.range);
        if (blocks[sym] && ev.range.rangeStart > blocks[sym].brokenAt) {
          delete blocks[sym];
          this.log("ANALYSTE", "Nouveau range détecté sur " + sym + " : symbole débloqué.");
          this.dirty = true;
        }
      } else if (ev.state === "BREAKOUT") {
        const tracked = this.trackedRanges.get(sym);
        const at = ev.brokenAt ?? now;
        if (!blocks[sym] || at > blocks[sym].brokenAt) {
          blocks[sym] = { brokenAt: at, top: tracked?.top ?? 0, bottom: tracked?.bottom ?? 0 };
          this.log("ANALYSTE", "CASSURE du range " + sym + " : symbole bloqué jusqu'à formation d'un nouveau range.");
          this.dirty = true;
        }
        this.trackedRanges.delete(sym);
      } else if (ev.state === "TREND") {
        this.trackedRanges.delete(sym);
      }
    }
    // A symbol blocked after a CASSURE stays shown as CASSURE until a new range is detected.
    for (const row of scan.rows) {
      if (blocks[row.symbol] && row.marketOpen && row.rangeState !== "EN RANGE") {
        row.rangeState = "CASSURE";
        if (row.statusLabel !== "EN COURS") row.statusLabel = "CASSURE";
        if (row.range) row.range = { ...row.range, state: "BREAKOUT" };
      }
    }
    this.scanRows = scan.rows;
    this.nextProposal = scan.bestProposal;
    this.state.scanned += 1;

    // Auto-follow active trade on chart unless user explicitly clicked another symbol
    if (this.state.position && !this.userSelectedSymbol) {
      this.selectedSymbol = this.state.position.symbol;
    } else if (!this.state.position && !this.userSelectedSymbol && this.nextProposal) {
      this.selectedSymbol = this.nextProposal.symbol;
    }

    // 3. EXECUTOR: if flat, not paused, daily +$32 target not reached, enter ANALYST's prepared signal!
    if (
      !this.state.position &&
      !this.state.paused &&
      !this.state.dailyTargetReached &&
      this.nextProposal &&
      now - this.lastCloseAt >= POST_CLOSE_DELAY_MS
    ) {
      this.tryEnterProposal(this.nextProposal, rates, now);
    }

    // Determine scene phase for animations
    if (this.state.dailyTargetReached) this.lastPhase = "target_reached";
    else if (this.state.position) this.lastPhase = "hold";
    else if (now - this.lastCloseAt < 3000) this.lastPhase = "exit";
    else if (this.nextProposal) this.lastPhase = "ready";
    else this.lastPhase = "scan";

    this.broadcast(false);
  }

  private tryEnterProposal(prop: AnalystProposal, rates: { eurusd: number; usdjpy: number }, now: number): void {
    const spec = INSTRUMENT_MAP.get(prop.symbol);
    if (!spec || !prop.edge || prop.rangeTop == null || prop.rangeBottom == null || prop.rangeMid == null) return;
    const tick = this.feed.getTick(spec.symbol);
    const fresh = isTickFreshForTrading(spec, tick, now);
    if (!fresh.open || !tick) return;
    if (this.state.rangeBlocks?.[spec.symbol]) return;

    const entryPrice = prop.direction === "BUY" ? tick.ask : tick.bid;
    const markPrice = prop.direction === "BUY" ? tick.bid : tick.ask;
    if (Math.abs(entryPrice / prop.entryRef - 1) > 0.0015) {
      this.log("RISQUE", "Entrée " + spec.symbol + " annulée : prix décalé depuis la préparation.");
      return;
    }
    const range: DetectedRange = {
      rangeStart: prop.rangeStart ?? now,
      top: prop.rangeTop,
      bottom: prop.rangeBottom,
      mid: prop.rangeMid,
      width: prop.rangeTop - prop.rangeBottom,
      bars: 0, topTouches: 0, bottomTouches: 0, efficiency: 0, drift: 0, emaSlope: 0,
      atr: prop.rangeAtr ?? 0,
      lastBarTime: 0,
    };
    // Re-validate on the fresh price: still inside the range and still in the played edge zone with rejection.
    if (liveBreakout(range, tick.mid, tick.spread)) return;
    const z = zoneSignal(range, tick.mid, closedCandles(this.feed.getCandles(spec.symbol), now));
    if (z.direction !== prop.direction) return;
    const perUnit = usdPerPriceUnit(spec, rates);
    const plan = planRangeTrade(range, prop.direction, entryPrice, tick.spread, spec.lotSize, perUnit);
    if (!plan.ok) return;
    const spreadUsd = round2(tick.spread * perUnit * plan.lotMult);

    const marginUsd = round2(computeMarginUsd(spec, entryPrice, rates) * plan.lotMult);
    if (this.state.cash < Math.max(5, marginUsd * 0.5)) {
      this.log("RISQUE", "Solde insuffisant ($" + this.state.cash.toFixed(2) + ") pour marge " + spec.symbol + ".");
      return;
    }

    const pnlUsd = round2(computePnlUsd(spec, prop.direction, entryPrice, markPrice, rates) * plan.lotMult);
    const pos: ScalpPosition = {
      id: uid("sc"),
      symbol: spec.symbol,
      label: spec.label,
      direction: prop.direction,
      lotSize: plan.lotSize,
      entryPrice,
      markPrice,
      spreadAtEntryUsd: spreadUsd,
      targetUsd: plan.targetUsd,
      stopUsd: plan.stopUsd,
      stopPrice: plan.stopPrice,
      targetPrice: plan.targetPrice,
      breakEvenArmed: false,
      peakPnlUsd: pnlUsd,
      pnlUsd,
      pnlPct: round2((pnlUsd / Math.max(1, this.state.cash)) * 100),
      marginUsd,
      openedAt: now,
      maxHoldSec: RANGE_MAX_HOLD_SEC,
      reason: prop.reason,
      source: tick.source,
      strategy: "range",
      lotMult: plan.lotMult,
      rangeTop: range.top,
      rangeBottom: range.bottom,
      rangeMid: range.mid,
      rangeStart: range.rangeStart,
      rangeAtr: range.atr,
      edge: prop.edge,
    };

    this.state.position = pos;
    this.state.entries += 1;
    this.userSelectedSymbol = false;
    this.selectedSymbol = spec.symbol;

    const edgeTxt = prop.edge === "BAS" ? "BAS du range" : "HAUT du range";
    this.log(
      "EXÉCUTEUR",
      prop.direction + " " + spec.symbol + " (" + plan.lotSize + " lot) @ " + entryPrice.toFixed(spec.decimals) + " · " + edgeTxt +
        " · Spread " + spreadUsd.toFixed(2) + " $ · TP milieu " + plan.targetPrice.toFixed(spec.decimals) + " (+" + plan.targetUsd.toFixed(2) +
        " $) / SL " + plan.stopPrice.toFixed(spec.decimals) + " (-" + plan.stopUsd.toFixed(2) + " $)",
    );
    this.emitEvent({
      id: uid("evt"),
      ts: now,
      type: "scalp_entry",
      symbol: spec.symbol,
      direction: prop.direction,
      entryPrice,
      equity: this.equity(),
      dailyPnlUsd: round2(this.state.dailyRealizedPnl),
      source: tick.source,
      message: "Entrée " + prop.direction + " " + spec.symbol + " @ " + entryPrice.toFixed(spec.decimals) + " · " + edgeTxt + " (spread " + spreadUsd.toFixed(2) + " $)",
    });
    this.dirty = true;
    void this.store.save(this.state);
  }

  private managePosition(rates: { eurusd: number; usdjpy: number }, now: number): void {
    const pos = this.state.position;
    if (!pos) return;
    const spec = INSTRUMENT_MAP.get(pos.symbol);
    if (!spec) return;
    const tick = this.feed.getTick(pos.symbol);
    if (!tick) return;

    const mult = pos.lotMult ?? (spec.lotSize > 0 ? pos.lotSize / spec.lotSize : 1);
    const exitPrice = pos.direction === "BUY" ? tick.bid : tick.ask;
    const pnlUsd = round2(computePnlUsd(spec, pos.direction, pos.entryPrice, exitPrice, rates) * mult);
    pos.markPrice = exitPrice;
    pos.pnlUsd = pnlUsd;
    pos.pnlPct = round2((pnlUsd / Math.max(1, this.state.cash)) * 100);
    pos.peakPnlUsd = Math.max(pos.peakPnlUsd, pnlUsd);
    const holdSec = Math.round((now - pos.openedAt) / 1000);

    const isRange = pos.strategy === "range" && pos.rangeTop != null && pos.rangeBottom != null;
    if (isRange) {
      // Mol's rule: as soon as a live tick breaks the range (top/bottom + buffer), close immediately,
      // whether in profit or loss, with reason CASSURE, and block the symbol until a new range forms.
      const rg = { top: pos.rangeTop!, bottom: pos.rangeBottom!, width: pos.rangeTop! - pos.rangeBottom!, atr: pos.rangeAtr ?? 0 };
      const brk = liveBreakout(rg, tick.mid, tick.spread);
      if (brk) {
        const closed = closedCandles(this.feed.getCandles(pos.symbol), now);
        const blocks = (this.state.rangeBlocks ??= {});
        blocks[pos.symbol] = { brokenAt: closed.length ? closed[closed.length - 1].t : now, top: rg.top, bottom: rg.bottom };
        this.trackedRanges.delete(pos.symbol);
        this.closePosition(pos, exitPrice, pnlUsd, holdSec, "CASSURE", now);
        return;
      }
    }

    // Arm break-even +$0.15 once profit hits +$1.10
    if (!pos.breakEvenArmed && pnlUsd >= SCALP_BREAKEVEN_TRIGGER_USD) {
      pos.breakEvenArmed = true;
      const perUnit = usdPerPriceUnit(spec, rates) * mult;
      const lockDist = SCALP_BREAKEVEN_LOCK_USD / perUnit;
      pos.stopPrice = pos.direction === "BUY" ? pos.entryPrice + lockDist : pos.entryPrice - lockDist;
      this.log("SORTIE", "Break-even armé sur " + pos.symbol + " (+" + SCALP_BREAKEVEN_LOCK_USD.toFixed(2) + " $ protégés).");
    }

    let reason: ScalpClosedTrade["exitReason"] | null = null;
    const hitTargetPrice = isRange && (pos.direction === "BUY" ? exitPrice >= pos.targetPrice : exitPrice <= pos.targetPrice);
    const stopHit = pos.direction === "BUY" ? exitPrice <= pos.stopPrice : exitPrice >= pos.stopPrice;
    if (hitTargetPrice || pnlUsd >= (isRange ? Math.max(pos.targetUsd, 2.0) : pos.targetUsd)) {
      reason = "TP";
    } else if (pos.breakEvenArmed && pnlUsd <= SCALP_BREAKEVEN_LOCK_USD) {
      reason = "BE";
    } else if (isRange ? !pos.breakEvenArmed && stopHit : pnlUsd <= -pos.stopUsd) {
      reason = "SL";
    } else if (holdSec >= pos.maxHoldSec) {
      reason = "TIME";
    }

    if (reason) {
      this.closePosition(pos, exitPrice, pnlUsd, holdSec, reason, now);
    }
  }

  private closePosition(
    pos: ScalpPosition,
    exitPrice: number,
    pnlUsd: number,
    holdSec: number,
    reason: ScalpClosedTrade["exitReason"],
    now: number,
  ): void {
    const spec = INSTRUMENT_MAP.get(pos.symbol);
    const dec = spec?.decimals ?? 2;

    this.state.cash = round2(this.state.cash + pnlUsd);
    this.state.dailyRealizedPnl = round2(this.state.dailyRealizedPnl + pnlUsd);
    this.state.exits += 1;
    if (pnlUsd >= 0) this.state.wins += 1;
    else this.state.losses += 1;
    this.state.position = null;
    this.lastCloseAt = now;
    this.symbolCooldowns.set(pos.symbol, now + SYMBOL_COOLDOWN_MS);

    const closed: ScalpClosedTrade = {
      id: pos.id,
      symbol: pos.symbol,
      label: pos.label,
      direction: pos.direction,
      lotSize: pos.lotSize,
      entryPrice: pos.entryPrice,
      exitPrice,
      spreadCostUsd: pos.spreadAtEntryUsd,
      pnlUsd,
      openedAt: pos.openedAt,
      closedAt: now,
      holdSec,
      exitReason: reason,
      note: pos.reason,
      source: pos.source,
    };
    this.state.trades = [closed, ...this.state.trades].slice(0, 200);
    this.state.flows = [
      {
        ts: now,
        kind: (reason === "MANUAL" ? "SELL" : reason) as "TP" | "SL" | "BE" | "TIME" | "SELL" | "CASSURE",
        symbol: pos.symbol,
        amountUsd: pnlUsd,
        equity: this.state.cash,
        note: `${pos.direction} ${pos.symbol} (${reason}, ${holdSec}s)`,
      },
      ...this.state.flows,
    ].slice(0, 200);

    const sign = pnlUsd >= 0 ? "+" : "";
    const motifFr = reason === "TP" ? "Objectif atteint" : reason === "SL" ? "Stop-loss" : reason === "BE" ? "Break-even" : reason === "CASSURE" ? "CASSURE du range" : "Temps écoulé";
    this.log(
      "SORTIE",
      `Clôture ${pos.symbol} (${motifFr}, ${holdSec}s) @ ${exitPrice.toFixed(dec)} · P&L ${sign}${pnlUsd.toFixed(2)} $ · Solde ${this.state.cash.toFixed(2)} $`,
    );
    this.emitEvent({
      id: uid("evt"),
      ts: now,
      type: "scalp_exit",
      symbol: pos.symbol,
      direction: pos.direction,
      entryPrice: pos.entryPrice,
      exitPrice,
      pnlUsd,
      holdSec,
      reason,
      equity: this.state.cash,
      dailyPnlUsd: round2(this.state.dailyRealizedPnl),
      source: pos.source,
      message: `Sortie ${pos.direction} ${pos.symbol} (${reason}, ${holdSec}s) : ${sign}${pnlUsd.toFixed(2)} $ · Capital ${this.state.cash.toFixed(2)} $`,
    });

    // Check Mol's +$32 daily profit target (Kuwait UTC+3 day). NO daily loss limit.
    if (this.state.dailyRealizedPnl >= DAILY_PROFIT_TARGET_USD && !this.state.dailyTargetReached) {
      this.state.dailyTargetReached = true;
      this.log(
        "RISQUE",
        `OBJECTIF JOURNALIER ATTEINT : +${this.state.dailyRealizedPnl.toFixed(2)} $ (seuil +${DAILY_PROFIT_TARGET_USD} $). Pause jusqu'à demain 00h00 heure du Koweït.`,
      );
      this.emitEvent({
        id: uid("evt"),
        ts: now,
        type: "daily_target_reached",
        symbol: pos.symbol,
        equity: this.state.cash,
        dailyPnlUsd: round2(this.state.dailyRealizedPnl),
        message: `Objectif +32 $ atteint (+${this.state.dailyRealizedPnl.toFixed(2)} $). Trading bloqué jusqu'à demain (heure Koweït).`,
      });
    }

    this.dirty = true;
    void this.store.save(this.state);
  }

  private log(agent: ScalpLog["agent"], action: string): void {
    this.state.logs = [{ ts: Date.now(), agent, action }, ...this.state.logs].slice(0, 60);
  }

  private emitEvent(ev: ScalpEvent): void {
    this.state.events = [...this.state.events, ev].slice(-300);
  }

  private chartRange(symbol: string, pos: ScalpPosition | null): ScalperSnapshot["chart"]["range"] {
    if (pos && pos.strategy === "range" && pos.rangeTop != null && pos.rangeBottom != null) {
      return { state: "RANGE", rangeStart: pos.rangeStart ?? null, top: pos.rangeTop, bottom: pos.rangeBottom, mid: pos.rangeMid ?? (pos.rangeTop + pos.rangeBottom) / 2, bars: 0, topTouches: 0, bottomTouches: 0 };
    }
    const row = this.scanRows.find((r) => r.symbol === symbol);
    return row?.range ?? null;
  }

  snapshot(): ScalperSnapshot {
    const now = Date.now();
    const equity = this.equity();
    const netPnl = round2(equity - this.state.startEquity);
    const roi = round2((netPnl / Math.max(1, this.state.startEquity)) * 100);
    const totalTrades = this.state.wins + this.state.losses;
    const winRatePct = totalTrades ? Math.round((this.state.wins / totalTrades) * 1000) / 10 : 0;

    const spec = INSTRUMENT_MAP.get(this.selectedSymbol) ?? INSTRUMENTS[0];
    const tick = this.feed.getTick(spec.symbol);
    const candles = this.feed.getCandles(spec.symbol).slice(-60);
    const closes = candles.map((c) => c.c);
    const emaFast = computeEma(closes, 9);
    const emaSlow = computeEma(closes, 21);
    const row = this.scanRows.find((r) => r.symbol === spec.symbol);
    const pos = this.state.position;
    const sameSymPos = pos && pos.symbol === spec.symbol ? pos : null;

    const executorStatus = this.state.dailyTargetReached
      ? `Objectif +${DAILY_PROFIT_TARGET_USD} $ atteint · Reprise demain`
      : this.state.paused
        ? "En pause manuelle"
        : pos
          ? `Gère ${pos.direction} ${pos.symbol} (${pos.pnlUsd >= 0 ? "+" : ""}${pos.pnlUsd.toFixed(2)} $)`
          : "Prêt · En attente d'un signal Analysé";

    const analystStatus = this.nextProposal
      ? `Prochain : ${this.nextProposal.direction} ${this.nextProposal.symbol} (score ${this.nextProposal.score}/100)`
      : `Scan en direct de ${INSTRUMENTS.length} marchés (Or, Indices, Forex)`;

    return {
      serverTime: now,
      startedAt: this.state.startedAt,
      paused: this.state.paused,
      live: true,
      engineType: "mt5-scalper",
      kuwaitTime: kuwaitTimeStr(now),
      kuwaitDate: this.state.dailyKuwaitDate,
      feed: this.feed.status(),
      wallet: {
        equity,
        cash: this.state.cash,
        startEquity: this.state.startEquity,
        netPnl,
        roi,
        dailyPnlUsd: round2(this.state.dailyRealizedPnl + (pos ? pos.pnlUsd : 0)),
        dailyTargetUsd: DAILY_PROFIT_TARGET_USD,
        dailyTargetReached: this.state.dailyTargetReached,
        winRatePct,
        wins: this.state.wins,
        losses: this.state.losses,
        totalTrades,
      },
      session: {
        scanned: this.state.scanned,
        entries: this.state.entries,
        exits: this.state.exits,
      },
      selectedSymbol: spec.symbol,
      symbols: this.scanRows,
      position: pos,
      nextProposal: this.nextProposal,
      chart: {
        symbol: spec.symbol,
        label: spec.label,
        decimals: spec.decimals,
        sourceLabel: spec.sourceLabel,
        bid: tick?.bid ?? 0,
        ask: tick?.ask ?? 0,
        mid: tick?.mid ?? 0,
        spreadUsd: row?.spreadUsd ?? 0,
        marketOpen: row?.marketOpen ?? false,
        candles,
        emaFast,
        emaSlow,
        trend: (emaFast[emaFast.length - 1] ?? 0) >= (emaSlow[emaSlow.length - 1] ?? 0) ? "up" : "down",
        markers: {
          entryPrice: sameSymPos ? sameSymPos.entryPrice : null,
          stopPrice: sameSymPos ? sameSymPos.stopPrice : null,
          targetPrice: sameSymPos ? sameSymPos.targetPrice : null,
          direction: sameSymPos ? sameSymPos.direction : null,
        },
        range: this.chartRange(spec.symbol, sameSymPos),
      },
      scene: {
        phase: this.lastPhase,
        executorStatus,
        analystStatus,
      },
      logs: this.state.logs.slice(0, 20),
      trades: this.state.trades.slice(0, 30),
      flows: this.state.flows.slice(0, 40),
      rules: RULES_FR,
    };
  }

  private broadcast(force: boolean): void {
    const now = Date.now();
    if (!force && now - this.lastBroadcastAt < 900) return;
    this.lastBroadcastAt = now;
    const snap = this.snapshot();
    for (const cb of this.listeners) cb(snap);
  }
}
