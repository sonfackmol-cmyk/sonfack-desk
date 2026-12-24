export type TradeDirection = "BUY" | "SELL";

export interface ScalpCandle {
  t: number;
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
  edge?: "BAS" | "HAUT";

  symbol: string;
  label: string;
  direction: TradeDirection;
  score: number;
  reason: string;
  entryRef: number;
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
}

export interface SymbolScanRow {
  rangeState?: "EN RANGE" | "TENDANCE" | "CASSURE" | "—";
  range?: RangeView | null;
  symbol: string;
  label: string;
  category: "metal" | "index" | "forex";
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
  statusLabel: string;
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
  entryPrice: number;
  markPrice: number;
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
  strategy?: "range" | "legacy";
  lotMult?: number;
  rangeTop?: number;
  rangeBottom?: number;
  rangeMid?: number;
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

export interface ScalpLog {
  ts: number;
  agent: string;
  action: string;
}

export interface ScalpFlow {
  ts: number;
  kind: string;
  symbol: string;
  amountUsd: number;
  equity: number;
  note: string;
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
