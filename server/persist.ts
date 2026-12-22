import { mkdir, readFile, rename, writeFile as writeFileFs } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import type { PersistedState } from "./types.ts";

const DATA_DIR = path.resolve(process.cwd(), "data");
const STATE_PATH = path.join(DATA_DIR, "desk-state.json");
const ROW_ID = "main";
const STATE_VERSION = 1;

export type PersistenceBackend = "postgres" | "file";

export interface PersistenceStatus {
  backend: PersistenceBackend;
  lastSavedAt: string | null;
  ok: boolean;
  restored: boolean;
  lastError: string | null;
}

/** Remove anything that looks like a connection string / credentials from an error message. */
function safeError(err: unknown): string {
  const e = err as { message?: string; code?: string; errors?: Array<{ message?: string; code?: string }> } | null;
  let msg = e?.message || "";
  if (!msg && Array.isArray(e?.errors)) msg = e!.errors!.map((x) => x.message || x.code || "").filter(Boolean).join("; ");
  if (!msg && e?.code) msg = `error ${e.code}`;
  if (!msg) msg = String(err ?? "unknown error");
  if (e?.code && !msg.includes(e.code)) msg += ` (${e.code})`;
  return msg
    .replace(/postgres(ql)?:\/\/\S+/gi, "postgres://***")
    .replace(/password=[^\s]+/gi, "password=***")
    .slice(0, 200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function normalize(parsed: PersistedState): PersistedState | null {
  if (!parsed || typeof parsed.cash !== "number" || typeof parsed.startedAt !== "number") return null;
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
}

// ── File backend (unchanged behaviour, used when DATABASE_URL is unset) ─────────

async function loadFileState(): Promise<{ state: PersistedState | null }> {
  try {
    const raw = await readFile(STATE_PATH, "utf8");
    return { state: normalize(JSON.parse(raw) as PersistedState) };
  } catch {
    return { state: null };
  }
}

async function saveFileState(state: PersistedState): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  await writeFileFs(tmp, JSON.stringify(state), "utf8");
  await rename(tmp, STATE_PATH);
}

// ── Postgres backend ──────────────────────────────────────────────────────────

function needsSsl(url: string): boolean {
  try {
    const u = new URL(url);
    const mode = (u.searchParams.get("sslmode") ?? "").toLowerCase();
    if (mode === "disable") return false;
    if (mode) return true;
    return !["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname);
  } catch {
    return true;
  }
}

export class StateStore {
  readonly backend: PersistenceBackend;
  private pool: pg.Pool | null = null;
  private tableReady = false;
  private lastSavedAt: number | null = null;
  private ok = true;
  private restored = false;
  private lastError: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private lastLoggedError = "";

  constructor(databaseUrl = process.env.DATABASE_URL) {
    const url = (databaseUrl ?? "").trim();
    this.backend = url ? "postgres" : "file";
    if (url) {
      this.pool = new pg.Pool({
        connectionString: url,
        ssl: needsSsl(url) ? { rejectUnauthorized: false } : undefined,
        max: 2,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
        keepAlive: true,
      });
      // Idle client errors (DB restart, Neon suspending compute) must not crash the process.
      this.pool.on("error", (err) => {
        this.ok = false;
        this.lastError = safeError(err);
        this.logError(`Postgres idle connection error: ${this.lastError}`);
      });
    }
  }

  private logError(message: string): void {
    if (message === this.lastLoggedError) return;
    this.lastLoggedError = message;
    console.error(`[persist] ${message}`);
  }

  status(): PersistenceStatus {
    return {
      backend: this.backend,
      lastSavedAt: this.lastSavedAt ? new Date(this.lastSavedAt).toISOString() : null,
      ok: this.ok,
      restored: this.restored,
      lastError: this.lastError,
    };
  }

  private async ensureTable(): Promise<void> {
    if (!this.pool || this.tableReady) return;
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS bot_state (
         id text PRIMARY KEY,
         state jsonb NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    this.tableReady = true;
  }

  /**
   * Load saved state. For Postgres, keeps retrying while the database is unreachable:
   * starting a fresh $100 wallet on a transient outage and later overwriting the saved
   * state would lose the wallet, so the engine must not start until the load succeeds.
   * Returns null when no saved state exists (fresh start).
   */
  async load(): Promise<PersistedState | null> {
    if (!this.pool) {
      const { state } = await loadFileState();
      this.restored = state !== null;
      return state;
    }
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        await this.ensureTable();
        const res = await this.pool.query<{ state: PersistedState; updated_at: Date }>(
          "SELECT state, updated_at FROM bot_state WHERE id = $1",
          [ROW_ID],
        );
        this.ok = true;
        this.lastError = null;
        if (res.rowCount && res.rows[0]) {
          const state = normalize(res.rows[0].state);
          this.restored = state !== null;
          this.lastSavedAt = new Date(res.rows[0].updated_at).getTime();
          if (state) return state;
          console.warn("[persist] Saved Postgres state is invalid; starting fresh $100 wallet.");
          return null;
        }
        // First activation: if a local file state exists (same instance), carry it over.
        const { state: fileState } = await loadFileState();
        if (fileState) {
          console.log("[persist] No Postgres state yet; importing existing local file state.");
          this.restored = true;
          return fileState;
        }
        this.restored = false;
        return null;
      } catch (err) {
        this.ok = false;
        this.lastError = safeError(err);
        const wait = Math.min(30_000, 2_000 * attempt);
        this.logError(`Postgres load failed (attempt ${attempt}): ${this.lastError}; retrying in ${Math.round(wait / 1000)}s`);
        await sleep(wait);
      }
    }
  }

  /** Save state. Never throws. Postgres writes are serialized so older snapshots can't overwrite newer ones. */
  save(state: PersistedState): Promise<boolean> {
    const snapshot = JSON.parse(JSON.stringify(state)) as PersistedState;
    const run = this.chain.then(() => this.doSave(snapshot));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async doSave(state: PersistedState): Promise<boolean> {
    try {
      if (!this.pool) {
        await saveFileState(state);
      } else {
        await this.ensureTable();
        const payload = { ...state, version: STATE_VERSION, savedAt: Date.now() };
        await this.pool.query(
          `INSERT INTO bot_state (id, state, updated_at) VALUES ($1, $2::jsonb, now())
           ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
          [ROW_ID, JSON.stringify(payload)],
        );
      }
      this.lastSavedAt = Date.now();
      if (!this.ok) console.log(`[persist] ${this.backend} saves recovered.`);
      this.ok = true;
      this.lastError = null;
      this.lastLoggedError = "";
      return true;
    } catch (err) {
      this.ok = false;
      this.lastError = safeError(err);
      this.logError(`${this.backend} save failed: ${this.lastError} (will retry)`);
      return false;
    }
  }

  async close(): Promise<void> {
    await this.chain.catch(() => undefined);
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {
        // ignore
      }
    }
  }
}

// Backwards-compatible helpers (file backend).
export async function loadState(): Promise<PersistedState> {
  const { state } = await loadFileState();
  return state ?? defaultState();
}

export async function saveState(state: PersistedState): Promise<void> {
  await saveFileState(state);
}
