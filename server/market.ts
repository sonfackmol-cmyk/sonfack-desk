import { FeedError, anyRateLimited, fetchJson, rateLimitedHosts } from "./http.ts";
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
const SOL_MINT = "So11111111111111111111111111111111111111112";

interface DexPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceUsd?: string;
  liquidity?: { usd?: number };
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

export class MarketFeed {
  private cache = new Map<string, Candidate>();
  private lastUniverseAt = 0;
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
    };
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

    try {
      const geckoPools = await this.loadGeckoUniverse();
      for (const candidate of geckoPools) next.set(candidate.pairAddress, candidate);
      geckoOk = geckoPools.length > 0;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "geckoterminal unavailable");
      if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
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
      if (this.cache.size > 80) {
        const keep = this.list().slice(0, 80);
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
    if (!got || Date.now() - updated.updatedAt > 1000) {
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
    const run = this.geckoChain.then(async () => {
      const wait = Math.max(0, 1200 - (Date.now() - this.lastGeckoAt));
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastGeckoAt = Date.now();
      return fetchJson(url);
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

  private async loadDexUniverse(): Promise<Candidate[]> {
    const addresses = new Set<string>();
    for (const url of [DEX_BOOSTS, DEX_PROFILES]) {
      const payload = (await fetchJson(url)) as Array<{ chainId?: string; tokenAddress?: string }>;
      for (const item of Array.isArray(payload) ? payload : []) {
        if (item.chainId === "solana" && item.tokenAddress) addresses.add(item.tokenAddress);
      }
    }
    const out: Candidate[] = [];
    const list = [...addresses].slice(0, 30);
    if (list.length > 0) {
      const payload = (await fetchJson(`${DEX_TOKENS}${list.join(",")}`)) as { pairs?: DexPair[] };
      for (const pair of payload.pairs ?? []) {
        const candidate = this.fromDex(pair);
        if (candidate) out.push(candidate);
      }
    }
    try {
      const search = (await fetchJson(DEX_SEARCH)) as { pairs?: DexPair[] };
      for (const pair of search.pairs ?? []) {
        const candidate = this.fromDex(pair);
        if (candidate) out.push(candidate);
      }
    } catch (err) {
      if (err instanceof FeedError && err.rateLimited) this.rateLimited = true;
    }
    return out;
  }

  private async loadDexPair(address: string, pairAddress: string): Promise<Candidate | null> {
    const payload = (await fetchJson(`${DEX_TOKENS}${address}`)) as { pairs?: DexPair[] };
    const pairs = (payload.pairs ?? []).map((pair) => this.fromDex(pair)).filter((pair): pair is Candidate => Boolean(pair));
    return pairs.find((pair) => pair.pairAddress === pairAddress) ?? pairs.sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0] ?? null;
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
}
