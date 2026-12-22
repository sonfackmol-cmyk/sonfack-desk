export class FeedError extends Error {
  status: number;
  rateLimited: boolean;

  constructor(message: string, status = 0, rateLimited = false) {
    super(message);
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

interface HostState {
  coolUntil: number;
  failures: number;
}

const hosts = new Map<string, HostState>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function hostCooling(url: string): boolean {
  const state = hosts.get(hostOf(url));
  return Boolean(state && Date.now() < state.coolUntil);
}

export function anyRateLimited(): boolean {
  const now = Date.now();
  for (const state of hosts.values()) {
    if (now < state.coolUntil) return true;
  }
  return false;
}

export function rateLimitedHosts(): string[] {
  const now = Date.now();
  return [...hosts.entries()].filter(([, state]) => now < state.coolUntil).map(([host]) => host);
}

export async function fetchJson(url: string, init?: RequestInit, timeoutMs = 9000): Promise<unknown> {
  const host = hostOf(url);
  const state = hosts.get(host) ?? { coolUntil: 0, failures: 0 };
  hosts.set(host, state);
  if (Date.now() < state.coolUntil) {
    throw new FeedError(`Rate limited — retrying real feed (${host})`, 429, true);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctrl.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "SonfackDesk/1.0",
        ...(init?.headers ?? {}),
      },
    });
    if (res.status === 429 || res.status === 418) {
      const retry = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retry) && retry > 0 ? retry * 1000 : Math.min(60000, 8000 * 2 ** state.failures);
      state.failures += 1;
      state.coolUntil = Date.now() + waitMs;
      throw new FeedError(`Rate limited — retrying real feed (${host})`, res.status, true);
    }
    if (!res.ok) {
      state.failures += 1;
      throw new FeedError(`HTTP ${res.status} from ${host}`, res.status, false);
    }
    state.failures = 0;
    return await res.json();
  } catch (err) {
    if (err instanceof FeedError) throw err;
    const message = err instanceof Error ? err.message : "network error";
    throw new FeedError(message, 0, false);
  } finally {
    clearTimeout(timer);
  }
}
