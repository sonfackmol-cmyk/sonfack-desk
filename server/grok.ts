import { timingSafeEqual } from "node:crypto";
import { fetchJson } from "./http.ts";
import type { Candidate } from "./types.ts";

/** Constant-time check of the x-grok-token header against GROK_TRADE_TOKEN. */
export function grokTokenOk(header: unknown): boolean {
  const expected = process.env.GROK_TRADE_TOKEN ?? "";
  const given = typeof header === "string" ? header : "";
  if (expected.length < 16 || given.length === 0) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function grokTokenConfigured(): boolean {
  return (process.env.GROK_TRADE_TOKEN ?? "").length >= 16;
}

export interface DexExtra {
  volumeM5: number | null;
  priceChangeH1: number | null;
  priceChangeH6: number | null;
  buysM5: number | null;
  sellsM5: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  fdv: number | null;
  marketCap: number | null;
  pairCreatedAt: number | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volumeH1: number | null;
  volumeH24: number | null;
  priceChangeM5: number | null;
  priceChangeH24: number | null;
  symbol: string | null;
  name: string | null;
  address: string | null;
  dexId: string | null;
  at: number;
}

interface DexPairFull {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceUsd?: string;
  liquidity?: { usd?: number };
  volume?: { m5?: number; h1?: number; h24?: number };
  priceChange?: { m5?: number; h1?: number; h6?: number; h24?: number };
  txns?: { m5?: { buys?: number; sells?: number }; h1?: { buys?: number; sells?: number } };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
}

const extras = new Map<string, DexExtra>();
const n = (v: unknown): number | null => {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) ? x : null;
};

function toExtra(p: DexPairFull): DexExtra {
  return {
    volumeM5: n(p.volume?.m5),
    priceChangeH1: n(p.priceChange?.h1),
    priceChangeH6: n(p.priceChange?.h6),
    buysM5: n(p.txns?.m5?.buys),
    sellsM5: n(p.txns?.m5?.sells),
    buysH1: n(p.txns?.h1?.buys),
    sellsH1: n(p.txns?.h1?.sells),
    fdv: n(p.fdv),
    marketCap: n(p.marketCap),
    pairCreatedAt: n(p.pairCreatedAt),
    priceUsd: n(p.priceUsd),
    liquidityUsd: n(p.liquidity?.usd),
    volumeH1: n(p.volume?.h1),
    volumeH24: n(p.volume?.h24),
    priceChangeM5: n(p.priceChange?.m5),
    priceChangeH24: n(p.priceChange?.h24),
    symbol: p.baseToken?.symbol ?? null,
    name: p.baseToken?.name ?? null,
    address: p.baseToken?.address ?? null,
    dexId: p.dexId ?? null,
    at: Date.now(),
  };
}

/** Fetch DexScreener details for up to 30 pairs per call; cached 20 s. Failures return cached/none. */
export async function dexExtras(pairAddresses: string[]): Promise<Map<string, DexExtra>> {
  const now = Date.now();
  const need = pairAddresses.filter((p) => {
    const e = extras.get(p);
    return !e || now - e.at > 20_000;
  });
  for (let i = 0; i < need.length; i += 30) {
    const chunk = need.slice(i, i + 30);
    try {
      const payload = (await fetchJson("https://api.dexscreener.com/latest/dex/pairs/solana/" + chunk.join(","))) as {
        pairs?: DexPairFull[] | null;
        pair?: DexPairFull | null;
      };
      const pairs = payload.pairs ?? (payload.pair ? [payload.pair] : []);
      for (const p of pairs) if (p.pairAddress) extras.set(p.pairAddress, toExtra(p));
    } catch {
      // keep whatever is cached
    }
  }
  const out = new Map<string, DexExtra>();
  for (const p of pairAddresses) {
    const e = extras.get(p);
    if (e) out.set(p, e);
  }
  return out;
}

/** Look up one Solana pair by pair address directly on DexScreener (for buys of pairs not in the cache). */
export async function dexPairByAddress(pairAddress: string): Promise<DexExtra | null> {
  const m = await dexExtras([pairAddress]);
  return m.get(pairAddress) ?? null;
}

export async function dexPairsByToken(address: string): Promise<{ pairAddress: string; extra: DexExtra } | null> {
  try {
    const payload = (await fetchJson("https://api.dexscreener.com/latest/dex/tokens/" + address)) as { pairs?: DexPairFull[] | null };
    const pairs = (payload.pairs ?? []).filter((p) => p.chainId === "solana" && p.pairAddress);
    pairs.sort((a, b) => (n(b.liquidity?.usd) ?? 0) - (n(a.liquidity?.usd) ?? 0));
    const best = pairs[0];
    if (!best?.pairAddress) return null;
    const extra = toExtra(best);
    extras.set(best.pairAddress, extra);
    return { pairAddress: best.pairAddress, extra };
  } catch {
    return null;
  }
}

export type { Candidate };

/**
 * Fetch the latest DexScreener price of one exact pair, bypassing the 20 s cache.
 * Returns null when DexScreener cannot be reached or does not list this pair.
 */
export async function dexPairFresh(
  pairAddress: string,
): Promise<{ pairAddress: string; priceUsd: number | null; liquidityUsd: number | null; at: number } | null> {
  try {
    const payload = (await fetchJson("https://api.dexscreener.com/latest/dex/pairs/solana/" + encodeURIComponent(pairAddress))) as {
      pairs?: DexPairFull[] | null;
      pair?: DexPairFull | null;
    };
    const pairs = payload.pairs ?? (payload.pair ? [payload.pair] : []);
    const p = pairs.find((x) => x.pairAddress === pairAddress);
    if (!p) return null;
    const extra = toExtra(p);
    extras.set(pairAddress, extra);
    return { pairAddress, priceUsd: extra.priceUsd, liquidityUsd: extra.liquidityUsd, at: extra.at };
  } catch {
    return null;
  }
}
