import WebSocket from "ws";
import { INSTRUMENTS, INSTRUMENT_MAP, normalizeBidAsk, validateTick } from "./scalperGuard.ts";
import type { InstrumentSpec, LiveTick, ScalpCandle } from "./scalperTypes.ts";

const TV_WS_URL = "wss://data.tradingview.com/socket.io/websocket";
const SQ_BASE = "https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/";

function tvFrame(obj: unknown): string {
  const s = typeof obj === "string" ? obj : JSON.stringify(obj);
  return "~m~" + s.length + "~m~" + s;
}

export class ScalperFeed {
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private sqTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private connected = false;
  private lastTickAt: number | null = null;
  private guardRejects = 0;
  private lastGuardMsg = "";

  private ticks = new Map<string, LiveTick>();
  private candles = new Map<string, ScalpCandle[]>();
  private tvToSym = new Map<string, string>();
  private rawTvState = new Map<string, { lp?: number; bid?: number; ask?: number; lp_time?: number; current_session?: string }>();
  private historyLoaded = new Set<string>();
  private onGuardRejectCb?: (symbol: string, reason: string) => void;

  constructor(onGuardReject?: (symbol: string, reason: string) => void) {
    this.onGuardRejectCb = onGuardReject;
    for (const spec of INSTRUMENTS) {
      this.tvToSym.set(spec.tvSymbol, spec.symbol);
      if (spec.tvFallback) this.tvToSym.set(spec.tvFallback, spec.symbol);
      this.candles.set(spec.symbol, []);
    }
  }

  start(): void {
    this.stopped = false;
    this.connectTv();
    void this.pollSwissquote();
    this.sqTimer = setInterval(() => void this.pollSwissquote(), 2500);
    this.sqTimer.unref();
    // Hydrate initial 1m candles sequentially for all 8 symbols
    void this.hydrateAllHistory();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sqTimer) clearInterval(this.sqTimer);
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  getTick(symbol: string): LiveTick | null {
    return this.ticks.get(symbol) ?? null;
  }

  getCandles(symbol: string): ScalpCandle[] {
    return this.candles.get(symbol) ?? [];
  }

  getRates(): { eurusd: number; usdjpy: number } {
    return {
      eurusd: this.ticks.get("EURUSD")?.mid ?? 1.07,
      usdjpy: this.ticks.get("USDJPY")?.mid ?? 160,
    };
  }

  status(): { connected: boolean; liveSymbols: number; totalSymbols: number; lastTickAt: number | null; guardRejects: number; detail: string } {
    const now = Date.now();
    let liveSymbols = 0;
    for (const spec of INSTRUMENTS) {
      const t = this.ticks.get(spec.symbol);
      if (t && now - t.ts <= 20_000 && now - t.receivedAt <= 20_000) liveSymbols += 1;
    }
    return {
      connected: this.connected || liveSymbols > 0,
      liveSymbols,
      totalSymbols: INSTRUMENTS.length,
      lastTickAt: this.lastTickAt,
      guardRejects: this.guardRejects,
      detail: this.lastGuardMsg || (this.connected ? `Flux TV WS + Swissquote (${liveSymbols}/${INSTRUMENTS.length} actifs)` : "Reconnexion flux temps réel..."),
    };
  }

  private connectTv(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(TV_WS_URL, {
        headers: { Origin: "https://www.tradingview.com", "User-Agent": "Mozilla/5.0" },
        handshakeTimeout: 10_000,
      });
      this.ws = ws;
      const qSession = "qs_" + Math.random().toString(36).slice(2, 12);

      ws.on("open", () => {
        this.connected = true;
        ws.send(tvFrame({ m: "set_auth_token", p: ["unauthorized_user_token"] }));
        ws.send(tvFrame({ m: "quote_create_session", p: [qSession] }));
        ws.send(tvFrame({ m: "quote_set_fields", p: [qSession, "lp", "bid", "ask", "chp", "lp_time", "current_session"] }));
        const syms = INSTRUMENTS.map((i) => i.tvSymbol);
        ws.send(tvFrame({ m: "quote_add_symbols", p: [qSession, ...syms] }));
      });

      ws.on("message", (buf) => {
        const str = buf.toString();
        const parts = str.split(/~m~\d+~m~/).filter(Boolean);
        for (const p of parts) {
          if (p.startsWith("~h~")) {
            if (ws.readyState === WebSocket.OPEN) ws.send(tvFrame(p));
            continue;
          }
          try {
            const msg = JSON.parse(p) as { m?: string; p?: unknown[] };
            if (msg.m === "qsd" && Array.isArray(msg.p)) {
              const item = msg.p[1] as { n?: string; v?: Record<string, unknown> } | undefined;
              if (item?.n && item.v) this.handleTvQuote(item.n, item.v);
            }
          } catch {
            // ignore non-json frames
          }
        }
      });

      ws.on("close", () => {
        this.connected = false;
        this.ws = null;
        if (!this.stopped) {
          this.reconnectTimer = setTimeout(() => this.connectTv(), 3000);
          this.reconnectTimer.unref();
        }
      });

      ws.on("error", () => {
        this.connected = false;
      });
    } catch {
      this.connected = false;
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connectTv(), 4000);
        this.reconnectTimer.unref();
      }
    }
  }

  private handleTvQuote(tvSym: string, v: Record<string, unknown>): void {
    const symbol = this.tvToSym.get(tvSym);
    if (!symbol) return;
    const spec = INSTRUMENT_MAP.get(symbol);
    if (!spec) return;

    const prevRaw = this.rawTvState.get(tvSym) ?? {};
    const merged = {
      lp: typeof v.lp === "number" ? v.lp : prevRaw.lp,
      bid: typeof v.bid === "number" ? v.bid : prevRaw.bid,
      ask: typeof v.ask === "number" ? v.ask : prevRaw.ask,
      lp_time: typeof v.lp_time === "number" ? v.lp_time : prevRaw.lp_time,
      current_session: typeof v.current_session === "string" ? v.current_session : prevRaw.current_session,
    };
    this.rawTvState.set(tvSym, merged);

    const norm = normalizeBidAsk(spec, merged.bid ?? 0, merged.ask ?? 0, merged.lp);
    if (!norm) return;
    const now = Date.now();
    const ts = merged.lp_time && merged.lp_time > 1_700_000_000 ? merged.lp_time * 1000 : now;
    this.applyTick(spec, norm.bid, norm.ask, norm.mid, norm.spread, ts, now, tvSym, merged.current_session ?? "market");
  }

  private async pollSwissquote(): Promise<void> {
    if (this.stopped) return;
    const sqSpecs = INSTRUMENTS.filter((i) => i.swissquotePair);
    await Promise.all(
      sqSpecs.map(async (spec) => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 5000);
          const res = await fetch(SQ_BASE + spec.swissquotePair, {
            signal: ctrl.signal,
            headers: { "User-Agent": "SonfackDesk/2.0", Accept: "application/json" },
          });
          clearTimeout(t);
          if (!res.ok) return;
          const data = (await res.json()) as Array<{ ts?: number; spreadProfilePrices?: Array<{ spreadProfile?: string; bid?: number; ask?: number }> }>;
          if (!Array.isArray(data) || data.length === 0) return;
          // Prefer prime/standard profile
          const row = data[0];
          const prof = row.spreadProfilePrices?.find((p) => p.spreadProfile === "prime") ?? row.spreadProfilePrices?.[0];
          if (!prof?.bid || !prof?.ask) return;
          const norm = normalizeBidAsk(spec, prof.bid, prof.ask);
          if (!norm) return;
          const now = Date.now();
          const ts = typeof row.ts === "number" && row.ts > 1_700_000_000_000 ? row.ts : now;

          const existing = this.ticks.get(spec.symbol);
          if (existing) {
            existing.secondaryMid = norm.mid;
            existing.secondaryAt = now;
          }
          // If TV WS is disconnected or stale (> 6s), use Swissquote directly as live primary!
          if (!existing || now - existing.receivedAt > 6_000) {
            this.applyTick(spec, norm.bid, norm.ask, norm.mid, norm.spread, ts, now, "Swissquote:" + spec.swissquotePair, "market");
          }
        } catch {
          // ignore transient poll errors
        }
      }),
    );
  }

  private applyTick(
    spec: InstrumentSpec,
    bid: number,
    ask: number,
    mid: number,
    spread: number,
    ts: number,
    now: number,
    source: string,
    session: string,
  ): void {
    const prev = this.ticks.get(spec.symbol) ?? null;
    const verdict = validateTick(spec, { bid, ask, mid, ts }, prev, now);
    if (!verdict.ok) {
      this.guardRejects += 1;
      this.lastGuardMsg = `Garde-fou ${spec.symbol}: ${verdict.reason}`;
      this.onGuardRejectCb?.(spec.symbol, verdict.reason ?? "tick rejeté");
      return;
    }

    const moved = !prev || Math.abs(prev.mid - mid) > 1e-12 || Math.abs(prev.bid - bid) > 1e-12 || Math.abs(prev.ask - ask) > 1e-12;
    const tick: LiveTick = {
      symbol: spec.symbol,
      bid,
      ask,
      mid,
      spread,
      ts,
      receivedAt: now,
      lastMoveAt: moved ? now : (prev?.lastMoveAt ?? now),
      source,
      session,
      secondaryMid: prev?.secondaryMid,
      secondaryAt: prev?.secondaryAt,
    };
    this.ticks.set(spec.symbol, tick);
    this.lastTickAt = now;
    this.updateCandle(spec.symbol, mid, ts);
  }

  private updateCandle(symbol: string, price: number, tsMs: number): void {
    // Only update candles when tick timestamp is reasonably current (don't draw fake current candles for closed markets)
    if (Date.now() - tsMs > 120_000) return;
    const minute = Math.floor(tsMs / 60_000) * 60_000;
    const list = this.candles.get(symbol) ?? [];
    const last = list[list.length - 1];
    if (last && last.t === minute) {
      last.c = price;
      last.h = Math.max(last.h, price);
      last.l = Math.min(last.l, price);
      last.v += 1;
    } else if (!last || minute > last.t) {
      list.push({ t: minute, o: last ? last.c : price, h: price, l: price, c: price, v: 1 });
      if (list.length > 240) list.splice(0, list.length - 240);
    }
    this.candles.set(symbol, list);
  }

  /** Fetch 60 real 1-minute historical bars from TradingView WS for all symbols on startup. */
  private async hydrateAllHistory(): Promise<void> {
    for (const spec of INSTRUMENTS) {
      if (this.stopped) return;
      if (this.historyLoaded.has(spec.symbol)) continue;
      const bars = await this.fetchTv1mBars(spec.tvSymbol, 150);
      if (bars.length >= 10) {
        this.candles.set(spec.symbol, bars);
        this.historyLoaded.add(spec.symbol);
      } else if (spec.tvFallback) {
        const fb = await this.fetchTv1mBars(spec.tvFallback, 150);
        if (fb.length >= 10) {
          this.candles.set(spec.symbol, fb);
          this.historyLoaded.add(spec.symbol);
        }
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  private fetchTv1mBars(tvSymbol: string, count: number): Promise<ScalpCandle[]> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (bars: ScalpCandle[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        resolve(bars);
      };
      const timer = setTimeout(() => finish([]), 6000);
      let ws: WebSocket;
      try {
        ws = new WebSocket(TV_WS_URL, {
          headers: { Origin: "https://www.tradingview.com", "User-Agent": "Mozilla/5.0" },
          handshakeTimeout: 5000,
        });
      } catch {
        finish([]);
        return;
      }
      const cs = "cs_" + Math.random().toString(36).slice(2, 12);
      ws.on("open", () => {
        ws.send(tvFrame({ m: "set_auth_token", p: ["unauthorized_user_token"] }));
        ws.send(tvFrame({ m: "chart_create_session", p: [cs, ""] }));
        ws.send(tvFrame({ m: "resolve_symbol", p: [cs, "sds_sym_1", `={"symbol":"${tvSymbol}","adjustment":"splits"}`] }));
        ws.send(tvFrame({ m: "create_series", p: [cs, "sds_1", "s1", "sds_sym_1", "1", count, ""] }));
      });
      ws.on("message", (buf) => {
        const parts = buf.toString().split(/~m~\d+~m~/).filter(Boolean);
        for (const p of parts) {
          if (p.startsWith("~h~")) {
            if (ws.readyState === WebSocket.OPEN) ws.send(tvFrame(p));
            continue;
          }
          try {
            const msg = JSON.parse(p) as { m?: string; p?: unknown[] };
            if (msg.m === "timescale_update" && Array.isArray(msg.p)) {
              const sds = (msg.p[1] as { sds_1?: { s?: Array<{ v?: number[] }> } })?.sds_1?.s;
              if (Array.isArray(sds) && sds.length > 0) {
                const bars: ScalpCandle[] = sds
                  .map((row) => row.v)
                  .filter((v): v is number[] => Array.isArray(v) && v.length >= 5)
                  .map((v) => ({
                    t: v[0] * 1000,
                    o: v[1],
                    h: v[2],
                    l: v[3],
                    c: v[4],
                    v: v[5] ?? 1,
                  }));
                finish(bars);
                return;
              }
            }
          } catch { /* ignore */ }
        }
      });
      ws.on("error", () => finish([]));
    });
  }
}
