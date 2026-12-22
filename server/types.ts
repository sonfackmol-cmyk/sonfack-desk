export type AgentId =
  | "TOKEN"
  | "SCOUT"
  | "RISK"
  | "CHIEF"
  | "RUG"
  | "WAIT"
  | "EXIT"
  | "SHILL"
  | "SIGNAL"
  | "JOURNAL"
  | "WHALE"
  | "SNIPER"
  | "DISPATCH";

export type Phase =
  | "idle"
  | "scout"
  | "preflight"
  | "veto"
  | "approve"
  | "entry"
  | "hold"
  | "half"
  | "trail"
  | "exit"
  | "cooldown";

export type CheckStatus = "pending" | "run" | "pass" | "fail";

export type MarketSource = "dexscreener" | "geckoterminal" | "hybrid" | "none";

export interface PreflightCheck {
  id: string;
  label: string;
  status: CheckStatus;
}

export interface Flight {
  agent: AgentId;
  mode: "desk" | "fly";
  x: number;
  y: number;
  effect: string | null;
}

export interface LogLine {
  ts: number;
  agent: string;
  action: string;
}

export interface DeskEvent {
  id: string;
  ts: number;
  type: "entry" | "veto" | "half_exit" | "stop_exit" | "trail_exit" | "scan" | "info";
  symbol: string;
  message: string;
  equity: number;
  pnlUsd?: number;
}

export interface TradeRecord {
  id: string;
  ts: number;
  symbol: string;
  side: "BUY" | "SELL" | "HALF" | "STOP" | "TRAIL" | "VETO";
  price: number;
  sizeUsd: number;
  qty: number;
  pnlUsd: number;
  reason: string;
}

export interface FlowRecord {
  ts: number;
  kind: string;
  symbol: string;
  amountUsd: number;
  equity: number;
  note: string;
}

export interface Position {
  symbol: string;
  name: string;
  address: string;
  pairAddress: string;
  dexId: string;
  entryPrice: number;
  qty: number;
  remainingQty: number;
  costUsd: number;
  remainingCostUsd: number;
  stopPrice: number;
  halfPrice: number;
  halved: boolean;
  peakPrice: number;
  trailPrice: number | null;
  openedAt: number;
  entryIndex: number;
}

export interface Candidate {
  symbol: string;
  name: string;
  address: string;
  pairAddress: string;
  dexId: string;
  priceUsd: number;
  liquidityUsd: number;
  volumeH1: number;
  volumeH24: number;
  priceChangeH24: number;
  priceChangeM5: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  authorityKnown: boolean;
  top10Pct: number;
  top10Known: boolean;
  mixerCluster: boolean;
  clusterKnown: boolean;
  riskSource: string;
  source: "dexscreener" | "geckoterminal";
  color: string;
  updatedAt: number;
}

export interface MarketTrade {
  ts: number;
  side: "buy" | "sell";
  price: number;
  sizeUsd: number;
  tx: string;
}

export interface Tag {
  symbol: string;
  label: string;
  kind: "blocked" | "stopped" | "sold" | "scan" | "entry";
  ts: number;
}

export interface PersistedState {
  startedAt: number;
  paused: boolean;
  cash: number;
  scanned: number;
  vetoes: number;
  entries: number;
  exits: number;
  position: Position | null;
  trades: TradeRecord[];
  flows: FlowRecord[];
  logs: LogLine[];
  events: DeskEvent[];
  tags: Tag[];
  stoppedSymbols: string[];
  recentSymbols: string[];
}

export interface BookLevel {
  price: number;
  size: number;
  depth: number;
}

export interface FeedStatus {
  status: string;
  source: MarketSource;
  rateLimited: boolean;
  lastRealTickAt: number | null;
  pairsCached: number;
  detail: string;
}

export interface DeskSnapshot {
  serverTime: number;
  startedAt: number;
  paused: boolean;
  live: boolean;
  marketSource: MarketSource;
  feed: FeedStatus;
  wallet: {
    equity: number;
    cash: number;
    netPnl: number;
    roi: number;
    multiple: number;
    startEquity: number;
  };
  session: {
    scanned: number;
    vetoes: number;
    entries: number;
    exits: number;
  };
  active: null | {
    symbol: string;
    name: string;
    address: string;
    pairAddress: string;
    price: number;
    changePct: number;
    liquidityUsd: number;
    volumeH24: number;
    color: string;
    source: string;
  };
  preflight: {
    visible: boolean;
    failed: boolean;
    spinning: boolean;
    checks: PreflightCheck[];
  };
  checklist: {
    authority: CheckStatus;
    liquidity: CheckStatus;
    top10: CheckStatus;
    monitor: string;
  };
  position: null | {
    symbol: string;
    entryPrice: number;
    price: number;
    qty: number;
    remainingQty: number;
    costUsd: number;
    pnlPct: number;
    pnlUsd: number;
    stopPrice: number;
    halfPrice: number;
    halved: boolean;
    trailPrice: number | null;
    peakPrice: number;
    stopWatch: boolean;
  };
  chart: {
    symbol: string;
    prices: number[];
    candles?: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }>;
    trend: "up" | "down";
    markers: {
      entryIndex: number | null;
      soldIndex: number | null;
      stopPrice: number | null;
      halfPrice: number | null;
      trailPrice: number | null;
      stopWatch: boolean;
    };
  };
  scene: {
    phase: Phase;
    flights: Flight[];
    vetoStamp: boolean;
    particles: boolean;
    hudFlash: boolean;
    soldMarker: boolean;
  };
  orderbook: {
    asks: BookLevel[];
    bids: BookLevel[];
    liquidityUsd: number;
    trades: MarketTrade[];
  };
  tags: Tag[];
  logs: LogLine[];
  positions: Array<{
    symbol: string;
    entryPrice: number;
    price: number;
    remainingQty: number;
    pnlPct: number;
    pnlUsd: number;
    stopPrice: number;
    trailPrice: number | null;
    halved: boolean;
  }>;
  trades: TradeRecord[];
  flows: FlowRecord[];
  rules: string[];
}
