export type MarketCategory = "metal" | "index" | "forex";
export type TradeDirection = "BUY" | "SELL";

export interface InstrumentSpec {
  symbol: string;
  label: string;
  category: MarketCategory;
  color: string;
  decimals: number;
  tvSymbol: string;
  tvFallback?: string;
  swissquotePair?: string; // e.g. "XAU/USD"
  /** Contract units per 1.00 lot (CFD/Forex standard). */
  lotSize: number;
  /** Units of quote currency gained per 1.0 price move for the chosen lotSize. */
  usdPerPointAtLot: number;
  /** Quote currency for conversion to USD ("USD" | "JPY" | "EUR"). */
  quoteCurrency: "USD" | "JPY" | "EUR";
  /** Conservative minimum spread in price units (applied if feed reports tighter/zero). */
  minSpread: number;
  /** Maximum acceptable spread cost in USD to enter a scalp. */
  maxSpreadUsd: number;
  /** Leverage used for margin calculation display. */
  leverage: number;
  /** Source description for transparency. */
  sourceLabel: string;
}

export interface LiveTick {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  ts: number;          // ms timestamp from feed (or receipt time if feed lacks ms)
  receivedAt: number;  // local receipt ms
  lastMoveAt: number;  // last time price actually changed
  source: string;
  session: string;
  secondaryMid?: number;
  secondaryAt?: number;
}

export interface ScalpCandle {
  t: number; // minute open timestamp in ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface RangeView {
  state: "RANGE" | "TREND" | "BREAKOUT" | "NODATA";
  rangeStart: number | null;
  top: number | null;
  bottom: number | null;
  mid: number | null;
  bars: number;
  topTouches: number;
  bottomTouches: number;
}

export interface AnalystProposal {
  symbol: string;
  label: string;
  direction: TradeDirection;
  score: number;
  reason: string;
  entryRef: number; // expected ask (BUY) or bid (SELL)
  bid: number;
  ask: number;
  spreadUsd: number;
  atrUsd: number;
  emaFast: number;
  emaSlow: number;
  rsi: number;
  targetUsd: number;
  stopUsd: number;
  preparedAt: number;
  valid: boolean;
  statusText: string;
  /** Range edge being played: "BAS" (buy near bottom) or "HAUT" (sell near top). */
  edge?: "BAS" | "HAUT";
  rangeTop?: number;
  rangeBottom?: number;
  rangeMid?: number;
  rangeStart?: number;
  rangeAtr?: number;
  lotSize?: number;
  lotMult?: number;
  stopPrice?: number;
  targetPrice?: number;
}

export interface SymbolScanRow {
  rangeState?: "EN RANGE" | "TENDANCE" | "CASSURE" | "—";
  range?: RangeView | null;
  symbol: string;
  label: string;
  category: MarketCategory;
  color: string;
  decimals: number;
  sourceLabel: string;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  spreadUsd: number;
  changePct: number;
  ageSec: number;
  marketOpen: boolean;
  tradable: boolean;
  statusLabel: string; // "EN COURS" | "PRÊT" | "LIVE" | "SPREAD" | "CALME" | "FERMÉ"
  trend: "UP" | "DOWN" | "FLAT";
  direction: TradeDirection | null;
  score: number;
  rsi: number;
  atrUsd: number;
  reason: string;
  candlesCount: number;
}

export interface ScalpPosition {
  id: string;
  symbol: string;
  label: string;
  direction: TradeDirection;
  lotSize: number;
  entryPrice: number; // ask for BUY, bid for SELL
  markPrice: number;  // current bid for BUY, ask for SELL
  spreadAtEntryUsd: number;
  targetUsd: number;
  stopUsd: number;
  stopPrice: number;
  targetPrice: number;
  breakEvenArmed: boolean;
  peakPnlUsd: number;
  pnlUsd: number;
  pnlPct: number;
  marginUsd: number;
  openedAt: number;
  maxHoldSec: number;
  reason: string;
  source: string;
  /** Range trade metadata (absent on legacy momentum positions). */
  strategy?: "range" | "legacy";
  lotMult?: number;
  rangeTop?: number;
  rangeBottom?: number;
  rangeMid?: number;
  rangeStart?: number;
  rangeAtr?: number;
  edge?: "BAS" | "HAUT";
}

export interface ScalpClosedTrade {
  id: string;
  symbol: string;
  label: string;
  direction: TradeDirection;
  lotSize: number;
  entryPrice: number;
  exitPrice: number;
  spreadCostUsd: number;
  pnlUsd: number;
  openedAt: number;
  closedAt: number;
  holdSec: number;
  exitReason: "TP" | "SL" | "BE" | "TIME" | "MANUAL" | "CASSURE";
  note: string;
  source: string;
}

export interface ScalpEvent {
  id: string;
  ts: number;
  type: "scalp_entry" | "scalp_exit" | "daily_target_reached" | "feed_guard" | "info";
  symbol: string;
  direction?: TradeDirection;
  entryPrice?: number;
  exitPrice?: number;
  pnlUsd?: number;
  holdSec?: number;
  reason?: string;
  equity: number;
  dailyPnlUsd: number;
  source?: string;
  message: string;
}

export interface ScalpLog {
  ts: number;
  agent: "ANALYSTE" | "EXÉCUTEUR" | "RISQUE" | "FLUX" | "SORTIE" | "JOURNAL";
  action: string;
}

export interface ScalpFlow {
  ts: number;
  kind: "SEED" | "BUY" | "SELL" | "TP" | "SL" | "TIME" | "BE" | "CASSURE";
  symbol: string;
  amountUsd: number;
  equity: number;
  note: string;
}

export interface ScalperPersistedState {
  startedAt: number;
  paused: boolean;
  cash: number;
  startEquity: number;
  dailyKuwaitDate: string;
  dailyStartEquity: number;
  dailyRealizedPnl: number;
  dailyTargetUsd: number;
  dailyTargetReached: boolean;
  scanned: number;
  entries: number;
  exits: number;
  wins: number;
  losses: number;
  position: ScalpPosition | null;
  trades: ScalpClosedTrade[];
  flows: ScalpFlow[];
  logs: ScalpLog[];
  events: ScalpEvent[];
  migrations: Record<string, boolean>;
  archivedMemecoin?: unknown;
  archivedMomentumScalper?: unknown;
  /** Symbols blocked after a range break: only a range starting after brokenAt is tradable. */
  rangeBlocks?: Record<string, { brokenAt: number; top: number; bottom: number }>;
  trackedRanges?: Record<string, unknown>;
}

export interface ScalperSnapshot {
  serverTime: number;
  startedAt: number;
  paused: boolean;
  live: boolean;
  engineType: "mt5-scalper";
  kuwaitTime: string;
  kuwaitDate: string;
  feed: {
    connected: boolean;
    liveSymbols: number;
    totalSymbols: number;
    lastTickAt: number | null;
    guardRejects: number;
    detail: string;
  };
  wallet: {
    equity: number;
    cash: number;
    startEquity: number;
    netPnl: number;
    roi: number;
    dailyPnlUsd: number;
    dailyTargetUsd: number;
    dailyTargetReached: boolean;
    winRatePct: number;
    wins: number;
    losses: number;
    totalTrades: number;
  };
  session: {
    scanned: number;
    entries: number;
    exits: number;
  };
  selectedSymbol: string;
  symbols: SymbolScanRow[];
  position: ScalpPosition | null;
  nextProposal: AnalystProposal | null;
  chart: {
    symbol: string;
    label: string;
    decimals: number;
    sourceLabel: string;
    bid: number;
    ask: number;
    mid: number;
    spreadUsd: number;
    marketOpen: boolean;
    candles: ScalpCandle[];
    emaFast: number[];
    emaSlow: number[];
    trend: "up" | "down";
    markers: {
      entryPrice: number | null;
      stopPrice: number | null;
      targetPrice: number | null;
      direction: TradeDirection | null;
    };
    range?: RangeView | null;
  };
  scene: {
    phase: "scan" | "ready" | "hold" | "exit" | "target_reached";
    executorStatus: string;
    analystStatus: string;
  };
  logs: ScalpLog[];
  trades: ScalpClosedTrade[];
  flows: ScalpFlow[];
  rules: string[];
}
