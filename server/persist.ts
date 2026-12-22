import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PersistedState } from "./types.ts";

const DATA_DIR = path.resolve(process.cwd(), "data");
const STATE_PATH = path.join(DATA_DIR, "desk-state.json");

export function defaultState(now = Date.now()): PersistedState {
  return {
    startedAt: now,
    paused: false,
    cash: 100,
    scanned: 0,
    vetoes: 0,
    entries: 0,
    exits: 0,
    position: null,
    trades: [],
    flows: [
      {
        ts: now,
        kind: "SEED",
        symbol: "USD",
        amountUsd: 100,
        equity: 100,
        note: "Demo account funded at $100.00",
      },
    ],
    logs: [
      {
        ts: now,
        agent: "CHIEF",
        action: "Desk online. $100.00 paper wallet armed. Live Solana feeds only. Rules 01-03 locked.",
      },
    ],
    events: [],
    tags: [],
    stoppedSymbols: [],
    recentSymbols: [],
  };
}

export async function loadState(): Promise<PersistedState> {
  try {
    const raw = await readFile(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw) as PersistedState;
    if (typeof parsed.cash !== "number" || typeof parsed.startedAt !== "number") {
      return defaultState();
    }
    return {
      ...defaultState(parsed.startedAt),
      ...parsed,
      paused: Boolean(parsed.paused),
      trades: parsed.trades ?? [],
      flows: parsed.flows ?? [],
      logs: parsed.logs ?? [],
      events: parsed.events ?? [],
      tags: parsed.tags ?? [],
      stoppedSymbols: parsed.stoppedSymbols ?? [],
      recentSymbols: parsed.recentSymbols ?? [],
    };
  } catch {
    return defaultState();
  }
}

export async function saveState(state: PersistedState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(state), "utf8");
  await rename(tmp, STATE_PATH);
}
