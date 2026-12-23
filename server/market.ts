import { FeedError, anyRateLimited, fetchJson, hostCooling, rateLimitedHosts } from "./http.ts";
import { rankCandlePriority } from "./candleCoverage.ts";
import type { Candidate, FeedStatus, MarketSource, MarketTrade } from "./types.ts";

const DEX_BOOSTS = "https://api.dexscreener.com/token-boosts/latest/v1";
const DEX_PROFILES = "https://api.dexscreener.com/token-profiles/latest/v1";
const DEX_TOKENS = "https://api.dexscreener.com/latest/dex/tokens/";
const DEX_SEARCH = "https://api.dexscreener.com/latest/dex/search?q=SOL";
const GECKO_TRENDING = "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1";
const GECKO_NEW = "https://api.geckoterminal.com/api/v2/networks/solana/new_pools?page=1";
const GECKO_POOL = "https://api.geckoterminal.com/api/v2/networks/solana/pools/";
const RUGCHECK = "https://api.rugcheck.xyz/v1/tokens/";
const SOL_RPC = "https://api.mainnet-beta.solana.com";
const SOL_RPC_FALLBACK = "https://solana-rpc.publicnode.com";
export interface OhlcvCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface PoolReserves {
  base: number;
  quote: number;
  quoteUsd?: number;
  solUsd: number;
  at: number;
  source: string;
}

const SOL_MINT = "So11111111111111111111111111111111111111112";

interface DexPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceUsd?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  priceNative?: string;
  volume?: { h1?: number; h24?: number };
  priceChange?: { h24?: number; m5?: number };
}

interface GeckoPool {
  id?: string;
  attributes?: {
    name?: string;
    address?: string;
    base_token_price_usd?: string;
    reserve_in_usd?: string;
    volume_usd?: { h1?: string; h24?: string };
    price_change_percentage?: { h24?: string; m5?: string };
  };
  relationships?: {
    base_token?: { data?: { id?: string } };
    quote_token?: { data?: { id?: string } };
    dex?: { data?: { id?: string } };
  };
}

function hash32(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function colorFor(symbol: string): string {
  const palette = ["#00E5FF", "#38BDF8", "#A855F7", "#FB923C", "#22C55E", "#FF3B6B", "#F472B6"];
  return palette[hash32(symbol) % palette.length];
}

function cleanSymbol(raw: string | undefined, fallback: string): string {
  const symbol = (raw ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12).toUpperCase();
  return symbol || fallback;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function mintFromGeckoId(id: string | undefined): string {
  if (!id) return "";
  return id.startsWith("solana_") ? id.slice("solana_".length) : id;
}

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const body = await fetchJson(
    SOL_RPC,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    8000,
  );
  const parsed = body as { result?: unknown; error?: { message?: string } };
  if (parsed.error) throw new FeedError(parsed.error.message ?? "rpc error");
  return parsed.result;
}


interface SwapPoint { t: number; side: "buy" | "sell"; priceSol: number; baseAmount: number; quoteAmount: number; tx: string }

async function rpcAt(url: string, method: string, params: unknown[]): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { method: "POST", signal: ctrl.signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!res.ok) throw new FeedError("HTTP " + res.status + " from " + url, res.status, res.status === 429);
    const parsed = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (parsed.error) throw new FeedError(parsed.error.message ?? "rpc error");
    return parsed.result;
  } finally {
    clearTimeout(timer);
  }
}

async function rpcAny(method: string, params: unknown[]): Promise<unknown> {
  try {
    return await rpcAt(SOL_RPC_FALLBACK, method, params);
  } catch {
    return await rpcAt(SOL_RPC, method, params);
  }
}


type RpcBal = { accountIndex?: number; owner?: string; mint?: string; uiTokenAmount?: { uiAmount?: number | null } };
type RpcTx = {
  meta?: { preTokenBalances?: RpcBal[]; postTokenBalances?: RpcBal[]; err?: unknown; loadedAddresses?: { writable?: string[]; readonly?: string[] } };
  transaction?: { message?: { accountKeys?: Array<string | { pubkey?: string }> } };
};

function txAccountKeys(tx: RpcTx): string[] {
  const keys = (tx.transaction?.message?.accountKeys ?? []).map((k) => (typeof k === "string" ? k : k.pubkey ?? ""));
  const loaded = tx.meta?.loadedAddresses;
  if (loaded) keys.push(...(loaded.writable ?? []), ...(loaded.readonly ?? []));
  return keys;
}

/**
 * Pools whose vault token accounts are owned by a shared program authority (e.g. Raydium CPMM)
 * cannot be decoded by "owner === pool". Find the pool's vault token accounts instead: the base
 * and SOL token accounts that appear in (almost) every transaction of the pool.
 */
function discoverVaults(txs: Array<RpcTx | null>, baseMint: string): { base: string; quote: string } | null {
  const baseCount = new Map<string, number>();
  const quoteCount = new Map<string, number>();
  let n = 0;
  for (const tx of txs) {
    if (!tx?.meta || tx.meta.err) continue;
    n += 1;
    const keys = txAccountKeys(tx);
    const seen = new Set<string>();
    for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) {
      if (typeof b.accountIndex !== "number") continue;
      const key = keys[b.accountIndex];
      if (!key) continue;
      if (b.mint === baseMint) seen.add("b:" + key);
      else if (b.mint === SOL_MINT) seen.add("q:" + key);
    }
    for (const k of seen) {
      const m = k[0] === "b" ? baseCount : quoteCount;
      m.set(k.slice(2), (m.get(k.slice(2)) ?? 0) + 1);
    }
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1])[0];
  const b = top(baseCount);
  const q = top(quoteCount);
  if (!b || !q || n < 2 || b[1] < Math.max(2, n * 0.5) || q[1] < Math.max(2, n * 0.5)) return null;
  return { base: b[0], quote: q[0] };
}

function vaultAmount(tx: RpcTx, arr: RpcBal[] | undefined, vault: string, mint: string): number {
  const keys = txAccountKeys(tx);
  const row = (arr ?? []).find((b) => typeof b.accountIndex === "number" && keys[b.accountIndex] === vault && b.mint === mint);
  if (row) return Number(row.uiTokenAmount?.uiAmount ?? 0);
  // Token account absent from one side means zero balance on that side.
  return 0;
}

export class MarketFeed {
  private cache = new Map<string, Candidate>();
  private lastUniverseAt = 0;
  private lastGeckoUniverseAt = 0;
  geckoDebug = { lastStatus: null as number | string | null, lastAt: 0, lastError: "", ok: 0, failed: 0, skippedCooling: 0 };
  rpcCandleDebug = { built: 0, failed: 0, lastError: "", lastMs: 0 };
  private universeInFlight = false;
  private geckoChain: Promise<void> = Promise.resolve();
  private lastGeckoAt = 0;
  source: MarketSource = "none";
  rateLimited = false;
  lastError = "";
  lastRealTickAt: number | null = null;
  detail = "Connecting to live Solana feeds";

  feedStatus(): FeedStatus {
    const limited = rateLimitedHosts();
    const rateLimited = this.cache.size === 0 && (this.rateLimited || limited.length > 0);
    let status = this.detail;
    if (rateLimited) status = "Rate limited — retrying real feed";
    else if (limited.length > 0 && this.cache.size > 0) status = `Live ${this.source} · ${limited[0]} cooling, retrying real feed`;
    else if (this.cache.size === 0) status = "Waiting for real Solana pairs";
    else if (this.source === "hybrid") status = "Live DexScreener + GeckoTerminal";
    else if (this.source === "dexscreener") status = "Live DexScreener";
    else if (this.source === "geckoterminal") status = "Live GeckoTerminal";
    return {
      status,
      source: this.source,
      rateLimited,
      lastRealTickAt: this.lastRealTickAt,
      pairsCached: this.cache.size,
      detail: this.detail,
      gecko: {
        cooling: hostCooling(GECKO_POOL),
        lastStatus: this.geckoDebug.lastStatus,
        lastAt: this.geckoDebug.lastAt || null,
        lastError: this.geckoDebug.lastError || null,
        ok: this.geckoDebug.ok,
        failed: this.geckoDebug.failed,
        skippedWhileCooling: this.geckoDebug.skippedCooling,
      },
      rpcCandles: { ...this.rpcCandleDebug },
    } as FeedStatus;
  }

  list(): Candidate[] {
    return [...this.cache.values()].sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  }

  pick(exclude: Set<string>): Candidate | null {
    const live = this.list().filter(
      (c) => c.priceUsd > 0 && c.pairAddress && !exclude.has(c.symbol) && !exclude.has(c.address) && !exclude.has(c.pairAddress),
    );
    if (live.length === 0) return null;
    return { ...live[Math.floor(Date.now() / 9000) % live.length] };
  }

  async refreshUniverse(force = false): Promise<void> {
    if (this.universeInFlight) return;
    if (!force && Date.now() - this.lastUniverseAt < 22000 && this.cache.size > 0) return;
    this.universeInFlight = true;
    const next = new Map<string, Candidate>();
    let dexOk = false;
    let geckoOk = false;
    const errors: string[] = [];

    const needGeckoUniv = force || this.cache.size === 0 || Date.now() - this.lastGeckoUniverseAt >= 65_000;
    if (needGeckoUniv && !hostCooling(GECKO_POOL)) {
      this.lastGeckoUniverseAt = Date.now();
      try {
        const geckoPools = await this.loadGeckoUniverse();
        for (const candidate of geckoPools) next.set(candidate.pairAddress, candidate);
        geckoOk = geckoPools.length > 0;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : "geckoterminal unavailable");
        if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
      }
    } else if (Date.now() - this.lastGeckoUniverseAt < 180_000 && !hostCooling(GECKO_POOL)) {
      geckoOk = true;
    }

    try {
      const dexPairs = await this.loadDexUniverse();
      for (const candidate of dexPairs) {
        const prev = next.get(candidate.pairAddress) ?? this.cache.get(candidate.pairAddress);
        next.set(candidate.pairAddress, prev ? this.mergeCandidate(prev, candidate) : candidate);
      }
      dexOk = dexPairs.length > 0;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "dexscreener unavailable");
      if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
    }

    if (next.size > 0) {
      for (const [key, value] of next) this.cache.set(key, value);
      if (this.cache.size > 160) {
        const score = (c: Candidate) => (c.liquidityUsd >= 15_000 ? 1 : 0) * Math.log10(1 + c.volumeH1) + Math.log10(1 + c.liquidityUsd) * 0.25;
        const keep = [...this.cache.values()].sort((a, b) => score(b) - score(a)).slice(0, 160);
        this.cache = new Map(keep.map((c) => [c.pairAddress, c]));
      }
      this.source = dexOk && geckoOk ? "hybrid" : dexOk ? "dexscreener" : "geckoterminal";
      this.rateLimited = false;
      this.lastError = "";
      this.detail = `${this.cache.size} live Solana pairs cached`;
      this.lastRealTickAt = Date.now();
    } else {
      this.lastError = errors.join(" | ") || "live feeds returned no Solana pairs";
      this.detail = this.rateLimited || anyRateLimited() ? "Rate limited — retrying real feed" : this.lastError;
      if (this.cache.size === 0) this.source = "none";
    }
    this.lastUniverseAt = Date.now();
    this.universeInFlight = false;
  }

  async refreshPair(candidate: Candidate): Promise<Candidate> {
    const updated = { ...candidate };
    let got = false;
    try {
      const dex = await this.loadDexPair(candidate.address, candidate.pairAddress);
      if (dex) {
        Object.assign(updated, dex, { source: "dexscreener" as const });
        got = true;
      }
    } catch (err) {
      if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
      this.lastError = err instanceof Error ? err.message : "dex pair refresh failed";
    }
    if (!got && !hostCooling(GECKO_POOL)) {
      try {
        const gecko = await this.loadGeckoPool(candidate.pairAddress);
        if (gecko) {
          if (!got) Object.assign(updated, gecko);
          else {
            updated.priceUsd = gecko.priceUsd || updated.priceUsd;
            updated.liquidityUsd = gecko.liquidityUsd || updated.liquidityUsd;
            updated.volumeH24 = gecko.volumeH24 || updated.volumeH24;
            updated.volumeH1 = gecko.volumeH1 || updated.volumeH1;
            updated.priceChangeH24 = gecko.priceChangeH24 || updated.priceChangeH24;
            updated.priceChangeM5 = gecko.priceChangeM5 || updated.priceChangeM5;
          }
          got = true;
        }
      } catch (err) {
        if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
        if (!got) this.lastError = err instanceof Error ? err.message : "gecko pair refresh failed";
      }
    }
    if (got && updated.priceUsd > 0) {
      updated.updatedAt = Date.now();
      const prev = this.cache.get(updated.pairAddress);
      this.cache.set(updated.pairAddress, prev ? this.mergeCandidate(prev, updated) : { ...updated });
      this.lastRealTickAt = Date.now();
      this.rateLimited = anyRateLimited();
      if (!this.rateLimited) this.detail = `Live tick ${updated.symbol} ${updated.priceUsd}`;
    } else if (this.rateLimited || anyRateLimited()) {
      this.detail = "Rate limited — retrying real feed";
    }
    return updated;
  }

  async loadOhlcv(pairAddress: string): Promise<number[]> {
    const url = `${GECKO_POOL}${pairAddress}/ohlcv/minute?aggregate=1&limit=120&currency=usd`;
    const payload = (await this.geckoJson(url)) as {
      data?: { attributes?: { ohlcv_list?: Array<[number, number, number, number, number, number]> } };
    };
    const rows = payload.data?.attributes?.ohlcv_list ?? [];
    const closes = rows
      .slice()
      .sort((a, b) => a[0] - b[0])
      .map((row) => num(row[4]))
      .filter((price) => price > 0);
    if (closes.length > 0) this.lastRealTickAt = Date.now();
    return closes;
  }

  async loadTrades(pairAddress: string): Promise<MarketTrade[]> {
    const payload = (await this.geckoJson(`${GECKO_POOL}${pairAddress}/trades`)) as {
      data?: Array<{
        attributes?: {
          block_timestamp?: string;
          kind?: string;
          volume_in_usd?: string;
          price_from_in_usd?: string;
          price_to_in_usd?: string;
          from_token_address?: string;
          to_token_address?: string;
          tx_hash?: string;
        };
      }>;
    };
    const trades: MarketTrade[] = [];
    for (const row of payload.data ?? []) {
      const a = row.attributes;
      if (!a) continue;
      const side = a.kind === "sell" ? "sell" : a.kind === "buy" ? "buy" : null;
      if (!side) continue;
      const price = side === "buy" ? num(a.price_to_in_usd) || num(a.price_from_in_usd) : num(a.price_from_in_usd) || num(a.price_to_in_usd);
      const sizeUsd = num(a.volume_in_usd);
      if (price <= 0 || sizeUsd <= 0) continue;
      trades.push({
        ts: a.block_timestamp ? Date.parse(a.block_timestamp) : Date.now(),
        side,
        price,
        sizeUsd,
        tx: a.tx_hash ?? "",
      });
    }
    trades.sort((a, b) => b.ts - a.ts);
    if (trades.length > 0) this.lastRealTickAt = Date.now();
    return trades.slice(0, 40);
  }


  private ohlcvCache = new Map<string, { at: number; candles: OhlcvCandle[] }>();
  private ohlcvFailAt = new Map<string, number>();
  private tradesCache = new Map<string, { at: number; trades: MarketTrade[]; source: string }>();
  private tradesFailAt = new Map<string, number>();
  private poolReserves = new Map<string, PoolReserves>();

  ohlcvFetchedAt(pairAddress: string): number | null {
    return this.ohlcvCache.get(pairAddress)?.at ?? null;
  }

  /** Real 1-minute OHLCV candles from GeckoTerminal, cached 45s, never returning stale cache past maxStaleMs. */
  async loadOhlcvCandles(pairAddress: string, maxStaleMs = 300_000): Promise<OhlcvCandle[]> {
    const now = Date.now();
    const cached = this.ohlcvCache.get(pairAddress);
    const cacheFresh = Boolean(cached && now - cached.at <= maxStaleMs);
    if (cached && now - cached.at < 45_000) return cached.candles;
    const failedAt = this.ohlcvFailAt.get(pairAddress) ?? 0;
    if (now - failedAt < 15_000) return cacheFresh ? cached!.candles : [];
    try {
      const url = `${GECKO_POOL}${pairAddress}/ohlcv/minute?aggregate=1&limit=60&currency=usd`;
      const payload = (await this.geckoJson(url)) as {
        data?: { attributes?: { ohlcv_list?: Array<[number, number, number, number, number, number]> } };
      };
      const candles = (payload.data?.attributes?.ohlcv_list ?? [])
        .map((r) => ({ t: num(r[0]) * 1000, o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), v: num(r[5]) }))
        .filter((c) => c.c > 0 && c.o > 0)
        .sort((a, b) => a.t - b.t);
      if (candles.length > 0) {
        this.ohlcvCache.set(pairAddress, { at: Date.now(), candles });
        this.ohlcvFailAt.delete(pairAddress);
        this.lastRealTickAt = Date.now();
        return candles;
      }
      this.ohlcvFailAt.set(pairAddress, Date.now());
    } catch {
      this.ohlcvFailAt.set(pairAddress, Date.now());
    }
    return cacheFresh ? cached!.candles : [];
  }

  /**
   * For pools with little 1-minute history (brand-new pools), build real candles from the
   * pool's actual swaps (GeckoTerminal trades, up to 300), bucketed by equal trade count.
   */
  async loadTradeCandles(pairAddress: string, target = 54): Promise<OhlcvCandle[]> {
    try {
      const payload = (await this.geckoJson(`${GECKO_POOL}${pairAddress}/trades?limit=300`)) as {
        data?: Array<{ attributes?: { block_timestamp?: string; kind?: string; volume_in_usd?: string; price_from_in_usd?: string; price_to_in_usd?: string } }>;
      };
      const pts = (payload.data ?? [])
        .map((row) => {
          const a = row.attributes ?? {};
          const price = a.kind === "buy" ? num(a.price_to_in_usd) || num(a.price_from_in_usd) : num(a.price_from_in_usd) || num(a.price_to_in_usd);
          return { t: a.block_timestamp ? Date.parse(a.block_timestamp) : 0, price, v: num(a.volume_in_usd) };
        })
        .filter((p) => p.price > 0 && p.t > 0)
        .sort((a, b) => a.t - b.t);
      if (pts.length < 4) return [];
      const buckets = Math.min(target, Math.max(2, Math.floor(pts.length / 2)));
      const out: OhlcvCandle[] = [];
      for (let i = 0; i < buckets; i += 1) {
        const start = Math.floor((i * pts.length) / buckets);
        const end = Math.max(start + 1, Math.floor(((i + 1) * pts.length) / buckets));
        const slice = pts.slice(start, end);
        const o = out.length ? out[out.length - 1].c : slice[0].price;
        const prices = slice.map((p) => p.price);
        out.push({
          t: slice[0].t,
          o,
          h: Math.max(o, ...prices),
          l: Math.min(o, ...prices),
          c: prices[prices.length - 1],
          v: slice.reduce((s, p) => s + p.v, 0),
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Real pool swaps. Primary: GeckoTerminal pool trades. If GeckoTerminal is rate limited
   * or empty, decode the pool's real on-chain swaps from Solana RPC transaction history
   * (vault balance deltas of the pool account). Never fabricates rows.
   */
  async loadPoolTrades(
    pairAddress: string,
    baseMint: string,
    tokenPriceUsd: number,
  ): Promise<{ trades: MarketTrade[]; source: string }> {
    const cached = this.tradesCache.get(pairAddress);
    if (cached && Date.now() - cached.at < 12_000) return { trades: cached.trades, source: cached.source };
    let trades: MarketTrade[] = [];
    let source = "";
    const geckoFailedAt = this.tradesFailAt.get(pairAddress) ?? 0;
    if (Date.now() - geckoFailedAt >= 20_000 && !hostCooling(GECKO_POOL)) {
      try {
        trades = await this.loadTrades(pairAddress);
        if (trades.length > 0) source = "geckoterminal";
      } catch {
        this.tradesFailAt.set(pairAddress, Date.now());
      }
    }
    if (trades.length === 0) {
      try {
        trades = await this.rpcTrades(pairAddress, baseMint, this.poolReserves.get(pairAddress)?.solUsd ?? 0, tokenPriceUsd);
        if (trades.length === 0) trades = await this.loadRpcTrades(pairAddress, baseMint, tokenPriceUsd);
        if (trades.length > 0) source = "solana-rpc";
      } catch {
        // keep previous cache
      }
    }
    if (trades.length > 0) {
      const entry = { at: Date.now(), trades, source };
      this.tradesCache.set(pairAddress, entry);
      return { trades, source };
    }
    if (cached) return { trades: cached.trades, source: cached.source };
    return { trades: [], source: "" };
  }

  private async loadRpcTrades(pairAddress: string, baseMint: string, tokenPriceUsd: number): Promise<MarketTrade[]> {
    const sigs = (await rpc("getSignaturesForAddress", [pairAddress, { limit: 14 }])) as Array<{
      signature: string;
      blockTime?: number;
      err?: unknown;
    }>;
    const ok = (sigs ?? []).filter((s) => !s.err).slice(0, 12);
    const out: MarketTrade[] = [];
    type Bal = { owner?: string; mint?: string; uiTokenAmount?: { uiAmount?: number | null } };
    for (let i = 0; i < ok.length; i += 4) {
      const batch = ok.slice(i, i + 4);
      const txs = await Promise.all(
        batch.map((s) =>
          rpc("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]).catch(() => null),
        ),
      );
      txs.forEach((tx, j) => {
        const meta = (tx as { meta?: { preTokenBalances?: Bal[]; postTokenBalances?: Bal[]; err?: unknown } } | null)?.meta;
        if (!meta || meta.err) return;
        const amount = (arr: Bal[] | undefined, mint: string) => {
          const row = (arr ?? []).find((b) => b.owner === pairAddress && b.mint === mint);
          return row ? Number(row.uiTokenAmount?.uiAmount ?? 0) : NaN;
        };
        const preBase = amount(meta.preTokenBalances, baseMint);
        const postBase = amount(meta.postTokenBalances, baseMint);
        const preQuote = amount(meta.preTokenBalances, SOL_MINT);
        const postQuote = amount(meta.postTokenBalances, SOL_MINT);
        if (![preBase, postBase, preQuote, postQuote].every((v) => Number.isFinite(v))) return;
        const dBase = postBase - preBase;
        const dQuote = postQuote - preQuote;
        if (Math.abs(dBase) <= 0 || Math.abs(dQuote) <= 0) return;
        // Pool base reserve falls => trader bought the token; rises => trader sold.
        const side: "buy" | "sell" = dBase < 0 ? "buy" : "sell";
        const priceSol = Math.abs(dQuote) / Math.abs(dBase);
        const priceUsd = tokenPriceUsd > 0 ? tokenPriceUsd : 0;
        const reserves = this.poolReserves.get(pairAddress);
        const solUsd = reserves?.solUsd ?? 0;
        const sizeUsd = solUsd > 0 ? Math.abs(dQuote) * solUsd : Math.abs(dBase) * priceUsd;
        const px = solUsd > 0 ? priceSol * solUsd : priceUsd;
        if (!(px > 0) || !(sizeUsd > 0)) return;
        out.push({
          ts: (batch[j].blockTime ?? Math.floor(Date.now() / 1000)) * 1000,
          side,
          price: px,
          sizeUsd,
          tx: batch[j].signature,
        });
      });
    }
    out.sort((a, b) => b.ts - a.ts);
    return out;
  }

  /** Real pool reserves (DexScreener liquidity.base / liquidity.quote), cached 20s. */
  async loadReserves(candidate: { address: string; pairAddress: string; priceUsd: number; liquidityUsd: number }): Promise<PoolReserves | null> {
    const cached = this.poolReserves.get(candidate.pairAddress);
    if (cached && Date.now() - cached.at < 20_000) return cached;
    try {
      const payload = (await fetchJson(`${DEX_TOKENS}${candidate.address}`)) as { pairs?: DexPair[] };
      const pair = (payload.pairs ?? []).find((p) => p.pairAddress === candidate.pairAddress);
      const base = num(pair?.liquidity?.base);
      const quote = num(pair?.liquidity?.quote);
      const priceUsd = num(pair?.priceUsd) || candidate.priceUsd;
      const priceNative = num(pair?.priceNative);
      if (base > 0 && quote > 0) {
        const res: PoolReserves = {
          base,
          quote,
          solUsd: priceNative > 0 ? priceUsd / priceNative : 0,
          at: Date.now(),
          source: "dexscreener",
        };
        this.poolReserves.set(candidate.pairAddress, res);
        return res;
      }
    } catch {
      // fall through to liquidity-based estimate
    }
    // Fallback: GeckoTerminal / DexScreener total liquidity (USD), split 50/50 across the two sides.
    const liq = candidate.liquidityUsd;
    if (liq > 0 && candidate.priceUsd > 0) {
      const res: PoolReserves = {
        base: liq / 2 / candidate.priceUsd,
        quote: 0,
        quoteUsd: liq / 2,
        solUsd: 0,
        at: Date.now(),
        source: "liquidity-usd",
      };
      this.poolReserves.set(candidate.pairAddress, res);
      return res;
    }
    return cached ?? null;
  }

  private swapCache = new Map<string, { at: number; swaps: SwapPoint[] }>();
  private swapInFlight = new Map<string, Promise<SwapPoint[]>>();

  private poolVaults = new Map<string, { base: string; quote: string } | null>();

  /** Real on-chain swaps of a pool, decoded from vault balance deltas (Solana RPC). Cached 40s. */
  async loadSwaps(pairAddress: string, baseMint: string, want = 150): Promise<SwapPoint[]> {
    const cached = this.swapCache.get(pairAddress);
    if (cached && Date.now() - cached.at < 40_000) return cached.swaps;
    const inflight = this.swapInFlight.get(pairAddress);
    if (inflight) return inflight;
    const job = (async () => {
      try {
        const sigs = ((await rpcAny("getSignaturesForAddress", [pairAddress, { limit: Math.min(400, want * 2) }])) ?? []) as Array<{ signature: string; blockTime?: number; err?: unknown }>;
        const ok = sigs.filter((s) => !s.err).slice(0, want);
        const fetched: Array<{ tx: RpcTx | null; blockTime?: number; signature: string }> = [];
        for (let i = 0; i < ok.length; i += 6) {
          const batch = ok.slice(i, i + 6);
          const txs = await Promise.all(
            batch.map((s) => rpcAny("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }]).catch(() => null)),
          );
          txs.forEach((tx, j) => fetched.push({ tx: tx as RpcTx | null, blockTime: batch[j].blockTime, signature: batch[j].signature }));
          await new Promise((r) => setTimeout(r, 120));
        }
        const decode = (useVaults: boolean): SwapPoint[] => {
          const vaults = useVaults ? this.poolVaults.get(pairAddress) : null;
          if (useVaults && !vaults) return [];
          const out: SwapPoint[] = [];
          for (const f of fetched) {
            const tx = f.tx;
            const meta = tx?.meta;
            if (!tx || !meta || meta.err) continue;
            const byOwner = (arr: RpcBal[] | undefined, mint: string) => {
              const row = (arr ?? []).find((b) => b.owner === pairAddress && b.mint === mint);
              return row ? Number(row.uiTokenAmount?.uiAmount ?? 0) : NaN;
            };
            const dBase = vaults
              ? vaultAmount(tx, meta.postTokenBalances, vaults.base, baseMint) - vaultAmount(tx, meta.preTokenBalances, vaults.base, baseMint)
              : byOwner(meta.postTokenBalances, baseMint) - byOwner(meta.preTokenBalances, baseMint);
            const dQuote = vaults
              ? vaultAmount(tx, meta.postTokenBalances, vaults.quote, SOL_MINT) - vaultAmount(tx, meta.preTokenBalances, vaults.quote, SOL_MINT)
              : byOwner(meta.postTokenBalances, SOL_MINT) - byOwner(meta.preTokenBalances, SOL_MINT);
            if (!Number.isFinite(dBase) || !Number.isFinite(dQuote) || Math.abs(dBase) <= 0 || Math.abs(dQuote) <= 0) continue;
            out.push({
              t: (f.blockTime ?? Math.floor(Date.now() / 1000)) * 1000,
              side: dBase < 0 ? "buy" : "sell",
              priceSol: Math.abs(dQuote) / Math.abs(dBase),
              baseAmount: Math.abs(dBase),
              quoteAmount: Math.abs(dQuote),
              tx: f.signature,
            });
          }
          out.sort((a, b) => a.t - b.t);
          return out;
        };
        let out = decode(Boolean(this.poolVaults.get(pairAddress)));
        if (out.length === 0 && !this.poolVaults.has(pairAddress)) {
          const vaults = discoverVaults(fetched.slice(0, 16).map((f) => f.tx), baseMint);
          this.poolVaults.set(pairAddress, vaults);
          if (vaults) out = decode(true);
        }
        if (out.length > 0) {
          this.swapCache.set(pairAddress, { at: Date.now(), swaps: out });
          return out;
        }
      } catch {
        // fall back to cached swaps
      }
      return cached?.swaps ?? [];
    })();
    this.swapInFlight.set(pairAddress, job);
    try {
      return await job;
    } finally {
      this.swapInFlight.delete(pairAddress);
    }
  }

  async loadRpcCandles(pairAddress: string, baseMint: string, solUsd: number, tokenPriceUsd: number): Promise<OhlcvCandle[]> {
    const swaps = await this.loadSwaps(pairAddress, baseMint, 180);
    if (swaps.length < 2) return [];
    let factor = solUsd > 0 ? solUsd : tokenPriceUsd > 0 ? tokenPriceUsd / swaps[swaps.length - 1].priceSol : 0;
    const spanMin = (swaps[swaps.length - 1].t - swaps[0].t) / 60_000;
    void spanMin;
    if (!(factor > 0)) return [];
    const byMinute = new Map<number, SwapPoint[]>();
    for (const s of swaps) {
      const minute = Math.floor(s.t / 60_000) * 60_000;
      const list = byMinute.get(minute) ?? [];
      list.push(s);
      byMinute.set(minute, list);
    }
    const minutes = [...byMinute.keys()].sort((a, b) => a - b);
    const out: OhlcvCandle[] = [];
    for (const minute of minutes) {
      const list = byMinute.get(minute)!;
      const prices = list.map((s) => s.priceSol * factor);
      const o = out.length ? out[out.length - 1].c : prices[0];
      out.push({ t: minute, o, h: Math.max(o, ...prices), l: Math.min(o, ...prices), c: prices[prices.length - 1], v: list.reduce((sum, s) => sum + s.quoteAmount * (solUsd || factor), 0) });
    }
    if (out.length >= 30 || swaps.length < 8) return out.slice(-60);
    const buckets = Math.min(54, Math.max(out.length, Math.floor(swaps.length / 2)));
    const fine: OhlcvCandle[] = [];
    for (let i = 0; i < buckets; i += 1) {
      const start = Math.floor((i * swaps.length) / buckets);
      const end = Math.max(start + 1, Math.floor(((i + 1) * swaps.length) / buckets));
      const slice = swaps.slice(start, end);
      const prices = slice.map((s) => s.priceSol * factor);
      const o = fine.length ? fine[fine.length - 1].c : prices[0];
      fine.push({ t: slice[0].t, o, h: Math.max(o, ...prices), l: Math.min(o, ...prices), c: prices[prices.length - 1], v: slice.reduce((sum, s) => sum + s.quoteAmount, 0) * (solUsd || factor) });
    }
    return fine.length > out.length ? fine : out.slice(-60);
  }

  async rpcTrades(pairAddress: string, baseMint: string, solUsd: number, tokenPriceUsd: number): Promise<MarketTrade[]> {
    const swaps = await this.loadSwaps(pairAddress, baseMint, 60);
    return swaps
      .map((s) => ({
        ts: s.t,
        side: s.side,
        price: solUsd > 0 ? s.priceSol * solUsd : tokenPriceUsd > 0 ? tokenPriceUsd * (s.priceSol / swaps[swaps.length - 1].priceSol) : 0,
        sizeUsd: solUsd > 0 ? s.quoteAmount * solUsd : s.baseAmount * tokenPriceUsd,
        tx: s.tx,
      }))
      .filter((t) => t.price > 0 && t.sizeUsd > 0)
      .sort((a, b) => b.ts - a.ts);
  }
  async loadRisk(candidate: Candidate): Promise<Candidate> {
    const next = { ...candidate };
    try {
      const report = (await fetchJson(`${RUGCHECK}${candidate.address}/report`)) as {
        mintAuthority?: string | null;
        freezeAuthority?: string | null;
        token?: { mintAuthority?: string | null; freezeAuthority?: string | null; supply?: string | number };
        topHolders?: Array<{ address?: string; owner?: string; pct?: number }>;
        insiderNetworks?: Array<{ currentHolding?: number; tokenAmount?: number }>;
        knownAccounts?: Record<string, { type?: string }>;
        risks?: Array<{ name?: string; level?: string }>;
      };
      next.mintAuthority = report.mintAuthority ?? report.token?.mintAuthority ?? null;
      next.freezeAuthority = report.freezeAuthority ?? report.token?.freezeAuthority ?? null;
      next.authorityKnown = true;
      const skip = new Set<string>([candidate.pairAddress]);
      for (const [addr, meta] of Object.entries(report.knownAccounts ?? {})) {
        if (meta?.type === "AMM" || meta?.type === "LOCKER") skip.add(addr);
      }
      const holders = (report.topHolders ?? []).filter((holder) => {
        const owner = holder.owner || "";
        const addr = holder.address || "";
        return (owner || addr) && !skip.has(owner) && !skip.has(addr);
      });
      if (holders.length > 0) {
        next.top10Pct = holders.slice(0, 10).reduce((sum, holder) => sum + num(holder.pct), 0);
        next.top10Known = true;
      }
      const supply = num(report.token?.supply);
      const networks = report.insiderNetworks ?? [];
      let maxClusterPct = 0;
      if (supply > 0) {
        for (const network of networks) {
          const holding = num(network.currentHolding ?? network.tokenAmount);
          maxClusterPct = Math.max(maxClusterPct, (holding / supply) * 100);
        }
        next.clusterKnown = true;
      }
      const riskHit = (report.risks ?? []).some((risk) => /mixer|cluster|bundle/i.test(`${risk.name ?? ""}`));
      next.mixerCluster = maxClusterPct >= 18 || riskHit;
      next.riskSource = "rugcheck";
      const cached = this.cache.get(candidate.pairAddress);
      if (cached) this.cache.set(candidate.pairAddress, { ...cached, ...next });
      return next;
    } catch (err) {
      if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
      this.lastError = err instanceof Error ? err.message : "rugcheck unavailable";
    }

    try {
      const info = (await rpc("getAccountInfo", [candidate.address, { encoding: "jsonParsed" }])) as {
        value?: { data?: { parsed?: { info?: { mintAuthority?: string | null; freezeAuthority?: string | null; supply?: string; decimals?: number } } } };
      };
      const mint = info?.value?.data?.parsed?.info;
      if (!mint) throw new FeedError("mint account missing");
      next.mintAuthority = mint.mintAuthority ?? null;
      next.freezeAuthority = mint.freezeAuthority ?? null;
      next.authorityKnown = true;
      const supplyRaw = num(mint.supply);
      const decimals = num(mint.decimals);
      const supply = supplyRaw / 10 ** decimals;
      const largest = (await rpc("getTokenLargestAccounts", [candidate.address])) as {
        value?: Array<{ address?: string; uiAmount?: number | null; uiAmountString?: string }>;
      };
      const amounts = (largest.value ?? [])
        .filter((row) => row.address !== candidate.pairAddress)
        .map((row) => num(row.uiAmount ?? row.uiAmountString))
        .filter((n) => n > 0)
        .sort((a, b) => b - a);
      if (supply > 0 && amounts.length > 0) {
        next.top10Pct = Math.max(0, Math.min(100, (amounts.slice(0, 10).reduce((sum, n) => sum + n, 0) / supply) * 100));
        next.top10Known = true;
        next.mixerCluster = amounts[0] / supply > 0.18;
        next.clusterKnown = true;
      }
      next.riskSource = "solana-rpc";
      return next;
    } catch (err) {
      if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
      this.lastError = err instanceof Error ? err.message : "on-chain risk unavailable";
      next.riskSource = "unavailable";
      return next;
    }
  }

  private mergeCandidate(a: Candidate, b: Candidate): Candidate {
    const riskFromA = a.authorityKnown || a.top10Known;
    return {
      ...a,
      ...b,
      priceUsd: b.priceUsd || a.priceUsd,
      liquidityUsd: b.liquidityUsd || a.liquidityUsd,
      volumeH1: b.volumeH1 || a.volumeH1,
      volumeH24: b.volumeH24 || a.volumeH24,
      priceChangeH24: b.priceChangeH24 || a.priceChangeH24,
      priceChangeM5: b.priceChangeM5 || a.priceChangeM5,
      mintAuthority: riskFromA && !b.authorityKnown ? a.mintAuthority : b.mintAuthority,
      freezeAuthority: riskFromA && !b.authorityKnown ? a.freezeAuthority : b.freezeAuthority,
      authorityKnown: a.authorityKnown || b.authorityKnown,
      top10Pct: b.top10Known ? b.top10Pct : a.top10Pct,
      top10Known: a.top10Known || b.top10Known,
      mixerCluster: b.clusterKnown ? b.mixerCluster : a.mixerCluster,
      clusterKnown: a.clusterKnown || b.clusterKnown,
      riskSource: b.riskSource !== "pending" ? b.riskSource : a.riskSource,
      source: b.source,
      updatedAt: Math.max(a.updatedAt, b.updatedAt),
    };
  }

  private async geckoJson(url: string): Promise<unknown> {
    if (hostCooling(url)) {
      this.geckoDebug.skippedCooling += 1;
      throw new FeedError("Rate limited — retrying real feed (api.geckoterminal.com)", 429, true);
    }
    const run = this.geckoChain.then(async () => {
      if (hostCooling(url)) {
        throw new FeedError("Rate limited — retrying real feed (api.geckoterminal.com)", 429, true);
      }
      const wait = Math.max(0, 2500 - (Date.now() - this.lastGeckoAt));
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastGeckoAt = Date.now();
      try {
        const out = await fetchJson(url);
        this.geckoDebug.ok += 1;
        this.geckoDebug.lastStatus = 200;
        this.geckoDebug.lastAt = Date.now();
        this.geckoDebug.lastError = "";
        return out;
      } catch (err) {
        this.geckoDebug.failed += 1;
        this.geckoDebug.lastAt = Date.now();
        if (err instanceof FeedError) {
          this.geckoDebug.lastStatus = err.status || "network";
          this.geckoDebug.lastError = err.message;
        } else {
          this.geckoDebug.lastStatus = "error";
          this.geckoDebug.lastError = err instanceof Error ? err.message : "unknown";
        }
        throw err;
      }
    });
    this.geckoChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async loadGeckoUniverse(): Promise<Candidate[]> {
    const pools: GeckoPool[] = [];
    for (const url of [GECKO_TRENDING, GECKO_NEW]) {
      const payload = (await this.geckoJson(url)) as { data?: GeckoPool[] };
      pools.push(...(payload.data ?? []));
    }
    const out: Candidate[] = [];
    for (const pool of pools) {
      const candidate = this.fromGecko(pool);
      if (candidate) out.push(candidate);
    }
    return out;
  }

  private dexSearchAt = 0;
  private dexSearchCache: Candidate[] = [];

  private async loadDexUniverse(): Promise<Candidate[]> {
    const addresses = new Set<string>();
    for (const url of [
      DEX_BOOSTS,
      DEX_PROFILES,
      "https://api.dexscreener.com/token-boosts/top/v1",
      "https://api.dexscreener.com/community-takeovers/latest/v1",
    ]) {
      try {
        const payload = (await fetchJson(url)) as Array<{ chainId?: string; tokenAddress?: string }>;
        for (const item of Array.isArray(payload) ? payload : []) {
          if (item.chainId === "solana" && item.tokenAddress) addresses.add(item.tokenAddress);
        }
      } catch (err) {
        if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
      }
    }
    const out: Candidate[] = [];
    const list = [...addresses].slice(0, 120);
    for (let i = 0; i < list.length; i += 30) {
      try {
        const payload = (await fetchJson(DEX_TOKENS + list.slice(i, i + 30).join(","))) as { pairs?: DexPair[] };
        for (const pair of payload.pairs ?? []) {
          const candidate = this.fromDex(pair);
          if (candidate) out.push(candidate);
        }
      } catch (err) {
        if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
      }
    }
    // Broader discovery via DexScreener search (refreshed every 2 min to stay light on the API).
    if (Date.now() - this.dexSearchAt >= 120_000 || this.dexSearchCache.length === 0) {
      const found: Candidate[] = [];
      const queries = ["SOL", "pump", "pumpswap", "raydium", "meteora", "bonk", "pumpfun", "meme", "WIF", "JUP", "POPCAT", "FARTCOIN", "TRUMP", "PENGU", "ai", "cat", "dog"];
      for (let i = 0; i < queries.length; i += 4) {
        const chunk = queries.slice(i, i + 4);
        const results = await Promise.all(
          chunk.map((q) =>
            fetchJson("https://api.dexscreener.com/latest/dex/search?q=" + encodeURIComponent(q)).catch(() => null),
          ),
        );
        for (const r of results) {
          for (const pair of ((r as { pairs?: DexPair[] } | null)?.pairs ?? [])) {
            const candidate = this.fromDex(pair);
            if (candidate) found.push(candidate);
          }
        }
      }
      if (found.length > 0) {
        this.dexSearchCache = found;
        this.dexSearchAt = Date.now();
      }
    }
    out.push(...this.dexSearchCache);
    return out;
  }

  private async loadDexPair(address: string, pairAddress: string): Promise<Candidate | null> {
    const payload = (await fetchJson(`${DEX_TOKENS}${address}`)) as { pairs?: DexPair[] };
    const pairs = (payload.pairs ?? []).map((pair) => this.fromDex(pair)).filter((pair): pair is Candidate => Boolean(pair));
    // Never silently substitute another pool of the same token: its price can differ completely.
    return pairs.find((pair) => pair.pairAddress === pairAddress) ?? null;
  }

  private async loadGeckoPool(pairAddress: string): Promise<Candidate | null> {
    const payload = (await this.geckoJson(`${GECKO_POOL}${pairAddress}`)) as { data?: GeckoPool };
    return payload.data ? this.fromGecko(payload.data) : null;
  }

  private fromDex(pair: DexPair): Candidate | null {
    if (pair.chainId !== "solana") return null;
    if (pair.quoteToken?.symbol !== "SOL" && pair.quoteToken?.address !== SOL_MINT) return null;
    const priceUsd = num(pair.priceUsd);
    const address = pair.baseToken?.address ?? "";
    const pairAddress = pair.pairAddress ?? "";
    if (!address || !pairAddress || priceUsd <= 0) return null;
    const symbol = cleanSymbol(pair.baseToken?.symbol, "TOKEN");
    return {
      symbol,
      name: pair.baseToken?.name ?? symbol,
      address,
      pairAddress,
      dexId: pair.dexId ?? "solana",
      priceUsd,
      liquidityUsd: num(pair.liquidity?.usd),
      volumeH1: num(pair.volume?.h1),
      volumeH24: num(pair.volume?.h24),
      priceChangeH24: num(pair.priceChange?.h24),
      priceChangeM5: num(pair.priceChange?.m5),
      mintAuthority: null,
      freezeAuthority: null,
      authorityKnown: false,
      top10Pct: 0,
      top10Known: false,
      mixerCluster: false,
      clusterKnown: false,
      riskSource: "pending",
      source: "dexscreener",
      color: colorFor(symbol),
      updatedAt: Date.now(),
    };
  }

  private fromGecko(pool: GeckoPool): Candidate | null {
    const attrs = pool.attributes;
    const pairAddress = attrs?.address ?? "";
    const quote = mintFromGeckoId(pool.relationships?.quote_token?.data?.id);
    const address = mintFromGeckoId(pool.relationships?.base_token?.data?.id);
    const priceUsd = num(attrs?.base_token_price_usd);
    if (!pairAddress || !address || quote !== SOL_MINT || priceUsd <= 0) return null;
    const [rawSymbol, rawQuote] = (attrs?.name ?? "TOKEN / SOL").split("/").map((part) => part.trim());
    if (rawQuote && rawQuote.toUpperCase() !== "SOL") return null;
    const symbol = cleanSymbol(rawSymbol, "TOKEN");
    return {
      symbol,
      name: rawSymbol || symbol,
      address,
      pairAddress,
      dexId: pool.relationships?.dex?.data?.id ?? "solana",
      priceUsd,
      liquidityUsd: num(attrs?.reserve_in_usd),
      volumeH1: num(attrs?.volume_usd?.h1),
      volumeH24: num(attrs?.volume_usd?.h24),
      priceChangeH24: num(attrs?.price_change_percentage?.h24),
      priceChangeM5: num(attrs?.price_change_percentage?.m5),
      mintAuthority: null,
      freezeAuthority: null,
      authorityKnown: false,
      top10Pct: 0,
      top10Known: false,
      mixerCluster: false,
      clusterKnown: false,
      riskSource: "pending",
      source: "geckoterminal",
      color: colorFor(symbol),
      updatedAt: Date.now(),
    };
  }

  /** Pairs (e.g. the open position) that must get candle budget first. Set by the engine. */
  private candlePriorityPairs: string[] = [];
  setCandlePriorityPairs(pairs: string[]): void {
    this.candlePriorityPairs = pairs.filter(Boolean).slice(0, 5);
  }

  /** Recently known DexScreener pair age in minutes (filled by the DexScreener sampler), or null. */
  private sampledPairCreatedAt = new Map<string, number>();
  private pairAgeMinutes(pairAddress: string): number | null {
    const c = this.sampledPairCreatedAt.get(pairAddress);
    return c && c > 0 ? (Date.now() - c) / 60_000 : null;
  }

  /** GeckoTerminal candles already cached (no network), if fetched within maxAgeMs. */
  ohlcvCached(pairAddress: string, maxAgeMs = 180_000): OhlcvCandle[] {
    const c = this.ohlcvCache.get(pairAddress);
    return c && Date.now() - c.at < maxAgeMs ? c.candles : [];
  }

  private rpcMinuteCache = new Map<string, { at: number; candles: OhlcvCandle[]; lastSwapAt: number }>();
  private rpcMinuteInflight = new Map<string, Promise<OhlcvCandle[]>>();

  /** True when GeckoTerminal is not cooling and its last call did not fail. */
  geckoHealthy(): boolean {
    if (hostCooling(GECKO_POOL)) return false;
    if (this.geckoDebug.lastStatus !== null && this.geckoDebug.lastStatus !== 200 && Date.now() - this.geckoDebug.lastAt < 120_000) return false;
    return true;
  }

  /**
   * Forward sampler: every ~12 s, read real DexScreener prices for the tracked active pairs
   * (batch endpoint, up to 30 pairs per call) and aggregate them server-side into 1-minute bars.
   * Used for pools whose on-chain signature history is flooded by non-swap transactions.
   */
  private sampled = new Map<string, Map<number, { o: number; h: number; l: number; c: number }>>();
  private samplerTimer: ReturnType<typeof setInterval> | null = null;
  samplerDebug = { polls: 0, lastAt: 0, lastError: "", tracked: 0, errors: 0 };

  /** Background warmer: keeps fresh RPC 1m candles cached for the top active pairs, so API calls read cache. */
  private warmerTimer: ReturnType<typeof setInterval> | null = null;
  private warmerBusy = false;
  warmerDebug = { runs: 0, lastAt: 0, warmed: 0, lastMs: 0 };

  startCandleWarmer(): void {
    if (this.warmerTimer) return;
    setTimeout(() => void this.warmCandles(), 8000).unref();
    this.warmerTimer = setInterval(() => void this.warmCandles(), 45_000);
    this.warmerTimer.unref();
  }

  private async warmCandles(): Promise<void> {
    if (this.warmerBusy) return;
    this.warmerBusy = true;
    const t0 = Date.now();
    let warmed = 0;
    try {
      const pool = [...this.cache.values()].filter((c) => c.priceUsd > 0 && c.liquidityUsd >= 15_000 && c.volumeH1 >= 5_000);
      const ranked = rankCandlePriority(
        [
          ...this.candlePriorityPairs
            .map((pa) => this.cache.get(pa))
            .filter((c): c is Candidate => Boolean(c && c.priceUsd > 0)),
          ...pool.sort((a, b) => b.volumeH1 - a.volumeH1),
        ].map((c) => ({
          c,
          pairAddress: c.pairAddress,
          liquidityUsd: c.liquidityUsd,
          volumeH1: c.volumeH1,
          pairAgeMinutes: this.pairAgeMinutes(c.pairAddress),
        })),
        this.candlePriorityPairs[0] ?? "",
      ).map((x) => x.c);
      // Spend the on-chain budget on pairs that still lack >= 20 real candles; pairs already covered
      // by the DexScreener sampler are skipped so the RPC load stays bounded.
      const now = Date.now();
      const needy = ranked.filter((c) => {
        if (this.candlePriorityPairs.includes(c.pairAddress)) return true;
        const samp = this.sampledCandles(c.pairAddress).candles;
        const rpc = this.rpcMinuteCached(c.pairAddress);
        const covered = (s: OhlcvCandle[]) => s.length >= 20 && now - s[s.length - 1].t <= 240_000;
        return !(covered(samp) || covered(rpc));
      });
      const targets = (needy.length > 0 ? needy : ranked).slice(0, 16);
      const deadline = t0 + 120_000;
      for (let i = 0; i < targets.length && Date.now() < deadline; i += 2) {
        const chunk = targets.slice(i, i + 2);
        const res = await Promise.all(
          chunk.map((c) =>
            Promise.race([
              this.loadRpcMinuteCandles(c.pairAddress, c.address, c.priceUsd).catch(() => []),
              new Promise<OhlcvCandle[]>((r) => setTimeout(() => r([]), 40_000).unref()),
            ]),
          ),
        );
        warmed += res.filter((r) => r.length > 0).length;
      }
    } finally {
      this.warmerBusy = false;
      this.warmerDebug.runs += 1;
      this.warmerDebug.lastAt = Date.now();
      this.warmerDebug.warmed = warmed;
      this.warmerDebug.lastMs = Date.now() - t0;
    }
  }

  rpcMinuteCached(pairAddress: string): OhlcvCandle[] {
    const c = this.rpcMinuteCache.get(pairAddress);
    return c && Date.now() - c.at < 180_000 ? c.candles : [];
  }

  startPriceSampler(): void {
    if (this.samplerTimer) return;
    const run = () => void this.samplePrices();
    setTimeout(run, 3000).unref();
    this.samplerTimer = setInterval(run, 12_000);
    this.samplerTimer.unref();
  }

  private samplerTargets: string[] = [];
  setSamplerTargets(pairs: string[]): void {
    this.samplerTargets = pairs.slice(0, 60);
  }

  private async samplePrices(): Promise<void> {
    try {
      // Sample the open position and the pairs that pass the trading hard filters first, then the
      // rest by 1h volume, so every tradable pair accumulates real sampled 1m bars.
      const activeC = [...this.cache.values()]
        .filter((c) => c.priceUsd > 0 && c.liquidityUsd >= 10_000)
        .sort((a, b) => b.volumeH1 - a.volumeH1);
      const pri = this.candlePriorityPairs
        .map((pa) => this.cache.get(pa))
        .filter((c): c is Candidate => Boolean(c && c.priceUsd > 0));
      const active = rankCandlePriority(
        [...pri, ...activeC].map((c) => ({
          pairAddress: c.pairAddress,
          liquidityUsd: c.liquidityUsd,
          volumeH1: c.volumeH1,
          pairAgeMinutes: this.pairAgeMinutes(c.pairAddress),
        })),
        this.candlePriorityPairs[0] ?? "",
      ).map((x) => x.pairAddress);
      const targets = [...new Set([...this.candlePriorityPairs, ...this.samplerTargets, ...active])].slice(0, 60);
      this.samplerDebug.tracked = targets.length;
      const minute = Math.floor(Date.now() / 60_000);
      for (let i = 0; i < targets.length; i += 30) {
        const chunk = targets.slice(i, i + 30);
        const payload = (await fetchJson("https://api.dexscreener.com/latest/dex/pairs/solana/" + chunk.join(","))) as {
          pairs?: Array<{ pairAddress?: string; priceUsd?: string; pairCreatedAt?: number }> | null;
          pair?: { pairAddress?: string; priceUsd?: string; pairCreatedAt?: number } | null;
        };
        const pairs = payload.pairs ?? (payload.pair ? [payload.pair] : []);
        for (const p of pairs) {
          const px = Number(p.priceUsd);
          if (p.pairAddress && typeof p.pairCreatedAt === "number" && p.pairCreatedAt > 0) {
            this.sampledPairCreatedAt.set(p.pairAddress, p.pairCreatedAt);
          }
          if (!p.pairAddress || !(px > 0)) continue;
          const bars = this.sampled.get(p.pairAddress) ?? new Map<number, { o: number; h: number; l: number; c: number }>();
          const cur = bars.get(minute);
          if (cur) {
            cur.h = Math.max(cur.h, px);
            cur.l = Math.min(cur.l, px);
            cur.c = px;
          } else {
            const prev = bars.get(minute - 1);
            const o = prev ? prev.c : px;
            bars.set(minute, { o, h: Math.max(o, px), l: Math.min(o, px), c: px });
          }
          for (const k of bars.keys()) if (k < minute - 90) bars.delete(k);
          this.sampled.set(p.pairAddress, bars);
        }
      }
      this.samplerDebug.polls += 1;
      this.samplerDebug.lastAt = Date.now();
      this.samplerDebug.lastError = "";
    } catch (err) {
      this.samplerDebug.errors += 1;
      this.samplerDebug.lastError = err instanceof Error ? err.message : "unknown";
    }
  }

  /** Sampled 1m closes, forward-filled across minutes with no poll, only from the first sample onward. */
  sampledCandles(pairAddress: string): { candles: OhlcvCandle[]; lastSampleAt: number } {
    const bars = this.sampled.get(pairAddress);
    if (!bars || bars.size === 0) return { candles: [], lastSampleAt: 0 };
    const keys = [...bars.keys()].sort((a, b) => a - b);
    const nowMin = Math.floor(Date.now() / 60_000);
    const out: OhlcvCandle[] = [];
    let prev: { o: number; h: number; l: number; c: number } | null = null;
    for (let m = keys[0]; m <= nowMin; m += 1) {
      const b = bars.get(m);
      if (b) {
        out.push({ t: m * 60_000, ...b, v: 0 });
        prev = b;
      } else if (prev) {
        out.push({ t: m * 60_000, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
      }
    }
    return { candles: out, lastSampleAt: this.samplerDebug.lastAt };
  }

  rpcMinuteFetchedAt(pairAddress: string): number | null {
    return this.rpcMinuteCache.get(pairAddress)?.at ?? null;
  }

  /**
   * Real 1-minute candles built from the pool's on-chain swaps (Solana RPC), used when GeckoTerminal
   * is unavailable. Signatures are grouped by minute; up to 2 real swaps per minute (first and last)
   * are decoded from vault balance deltas, so open/high/low/close come from actual trades.
   * Minutes without swaps carry the previous close (standard empty-bar handling). USD conversion uses
   * the pool's current SOL price implied by DexScreener (priceUsd / priceNative) or the live token price.
   */
  async loadRpcMinuteCandles(pairAddress: string, baseMint: string, tokenPriceUsd: number, minutes = 45): Promise<OhlcvCandle[]> {
    const cached = this.rpcMinuteCache.get(pairAddress);
    if (cached && Date.now() - cached.at < 30_000) return cached.candles;
    const inflight = this.rpcMinuteInflight.get(pairAddress);
    if (inflight) return inflight;
    const job = this.buildRpcMinuteCandles(pairAddress, baseMint, tokenPriceUsd, minutes).finally(() => {
      this.rpcMinuteInflight.delete(pairAddress);
    });
    this.rpcMinuteInflight.set(pairAddress, job);
    return job;
  }

  private async buildRpcMinuteCandles(pairAddress: string, baseMint: string, tokenPriceUsd: number, minutes: number): Promise<OhlcvCandle[]> {
    const t0 = Date.now();
    try {
      type Sig = { signature: string; blockTime?: number; err?: unknown };
      const nowMin = Math.floor(Date.now() / 60_000);
      const oldestWanted = (nowMin - minutes) * 60_000;
      const sigs: Sig[] = [];
      let before: string | undefined;
      for (let page = 0; page < 3; page += 1) {
        const batch = ((await rpcAny("getSignaturesForAddress", [pairAddress, { limit: 1000, ...(before ? { before } : {}) }])) ?? []) as Sig[];
        sigs.push(...batch);
        if (batch.length < 1000) break;
        const last = batch[batch.length - 1];
        before = last.signature;
        if ((last.blockTime ?? 0) * 1000 < oldestWanted) break;
      }
      const ok = sigs.filter((s) => !s.err && s.blockTime && s.blockTime * 1000 >= oldestWanted);
      if (ok.length === 0) throw new Error("no recent on-chain signatures");
      // newest first; group by minute
      const byMin = new Map<number, Sig[]>();
      for (const s of ok) {
        const m = Math.floor((s.blockTime ?? 0) / 60);
        const list = byMin.get(m) ?? [];
        list.push(s);
        byMin.set(m, list);
      }
      const picks: Sig[] = [];
      for (const list of byMin.values()) {
        picks.push(list[0]);
        if (list.length > 1) picks.push(list[list.length - 1]);
        if (list.length > 4) picks.push(list[Math.floor(list.length / 2)]);
      }
      const fetched: Array<{ tx: RpcTx | null; blockTime?: number; signature: string }> = [];
      for (let i = 0; i < picks.length; i += 10) {
        const batch = picks.slice(i, i + 10);
        const txs = await Promise.all(
          batch.map((s) => rpcAny("getTransaction", [s.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }]).catch(() => null)),
        );
        txs.forEach((tx, j) => fetched.push({ tx: tx as RpcTx | null, blockTime: batch[j].blockTime, signature: batch[j].signature }));
      }
      if (!this.poolVaults.has(pairAddress)) {
        this.poolVaults.set(pairAddress, discoverVaults(fetched.slice(0, 16).map((f) => f.tx), baseMint));
      }
      const vaults = this.poolVaults.get(pairAddress) ?? null;
      const swaps: Array<{ t: number; priceSol: number }> = [];
      for (const f of fetched) {
        const tx = f.tx;
        const meta = tx?.meta;
        if (!tx || !meta || meta.err) continue;
        const byOwner = (arr: RpcBal[] | undefined, mint: string) => {
          const row = (arr ?? []).find((b) => b.owner === pairAddress && b.mint === mint);
          return row ? Number(row.uiTokenAmount?.uiAmount ?? 0) : NaN;
        };
        const dBase = vaults
          ? vaultAmount(tx, meta.postTokenBalances, vaults.base, baseMint) - vaultAmount(tx, meta.preTokenBalances, vaults.base, baseMint)
          : byOwner(meta.postTokenBalances, baseMint) - byOwner(meta.preTokenBalances, baseMint);
        const dQuote = vaults
          ? vaultAmount(tx, meta.postTokenBalances, vaults.quote, SOL_MINT) - vaultAmount(tx, meta.preTokenBalances, vaults.quote, SOL_MINT)
          : byOwner(meta.postTokenBalances, SOL_MINT) - byOwner(meta.preTokenBalances, SOL_MINT);
        if (!Number.isFinite(dBase) || !Number.isFinite(dQuote) || Math.abs(dBase) <= 0 || Math.abs(dQuote) <= 0) continue;
        swaps.push({ t: (f.blockTime ?? 0) * 1000, priceSol: Math.abs(dQuote) / Math.abs(dBase) });
      }
      if (swaps.length < 2) throw new Error("could not decode swaps (" + fetched.length + " tx fetched)");
      swaps.sort((a, b) => a.t - b.t);
      const solUsd = this.poolReserves.get(pairAddress)?.solUsd ?? 0;
      const factor = solUsd > 0 ? solUsd : tokenPriceUsd > 0 ? tokenPriceUsd / swaps[swaps.length - 1].priceSol : 0;
      if (!(factor > 0)) throw new Error("no USD conversion factor");
      const groups = new Map<number, number[]>();
      for (const s of swaps) {
        const m = Math.floor(s.t / 60_000);
        const g = groups.get(m) ?? [];
        g.push(s.priceSol * factor);
        groups.set(m, g);
      }
      const firstMin = Math.min(...groups.keys());
      const out: OhlcvCandle[] = [];
      let prev = 0;
      for (let m = firstMin; m <= nowMin; m += 1) {
        const g = groups.get(m);
        if (g && g.length) {
          const o = prev > 0 ? prev : g[0];
          out.push({ t: m * 60_000, o, h: Math.max(o, ...g), l: Math.min(o, ...g), c: g[g.length - 1], v: 0 });
          prev = g[g.length - 1];
        } else if (prev > 0) {
          out.push({ t: m * 60_000, o: prev, h: prev, l: prev, c: prev, v: 0 });
        }
      }
      this.rpcMinuteCache.set(pairAddress, { at: Date.now(), candles: out, lastSwapAt: swaps[swaps.length - 1].t });
      this.rpcCandleDebug.built += 1;
      this.rpcCandleDebug.lastMs = Date.now() - t0;
      this.rpcCandleDebug.lastError = "";
      return out;
    } catch (err) {
      this.rpcCandleDebug.failed += 1;
      this.rpcCandleDebug.lastError = err instanceof Error ? err.message : "unknown";
      this.rpcCandleDebug.lastMs = Date.now() - t0;
      const cached = this.rpcMinuteCache.get(pairAddress);
      return cached && Date.now() - cached.at < 180_000 ? cached.candles : [];
    }
  }
}
