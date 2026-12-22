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

export type CheckStatus = "pending" | "run" | "pass" | "fail";

export interface DeskSnapshot {
  serverTime: number;
  startedAt: number;
  paused: boolean;
  live: boolean;
  marketSource: string;
  feed: {
    status: string;
    source: string;
    rateLimited: boolean;
    lastRealTickAt: number | null;
    pairsCached: number;
    detail: string;
  };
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
    checks: { id: string; label: string; status: CheckStatus }[];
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
    phase: string;
    flights: { agent: AgentId; mode: "desk" | "fly"; x: number; y: number; effect: string | null }[];
    vetoStamp: boolean;
    particles: boolean;
    hudFlash: boolean;
    soldMarker: boolean;
  };
  orderbook: {
    asks: { price: number; size: number; depth: number }[];
    bids: { price: number; size: number; depth: number }[];
    liquidityUsd: number;
    trades: { ts: number; side: "buy" | "sell"; price: number; sizeUsd: number; tx: string }[];
  };
  tags: { symbol: string; label: string; kind: string; ts: number }[];
  logs: { ts: number; agent: string; action: string }[];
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
  trades: Array<{
    id: string;
    ts: number;
    symbol: string;
    side: string;
    price: number;
    sizeUsd: number;
    qty: number;
    pnlUsd: number;
    reason: string;
  }>;
  flows: Array<{
    ts: number;
    kind: string;
    symbol: string;
    amountUsd: number;
    equity: number;
    note: string;
  }>;
  rules: string[];
}
