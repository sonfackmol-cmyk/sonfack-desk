import { mkdir, readFile, rename, writeFile as writeFileFs } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { kuwaitDateStr } from "./scalperGuard.ts";
import type { ScalperPersistedState } from "./scalperTypes.ts";

const DATA_DIR = path.resolve(process.cwd(), "data");
const STATE_PATH = path.join(DATA_DIR, "scalper-state.json");
const ROW_ID = "main";
const MIGRATION_FLAG = "scalperReset100_20261224";
const RANGE_RESET_FLAG = "rangeReset100_20261224";

export interface PersistenceStatus {
  backend: "postgres" | "file";
  lastSavedAt: string | null;
  ok: boolean;
  restored: boolean;
  lastError: string | null;
}

function safeError(err: unknown): string {
  const e = err as { message?: string; code?: string } | null;
  const msg = (e?.message || String(err ?? "unknown error"))
    .replace(/postgres(ql)?:\/\/\S+/gi, "postgres://***")
    .replace(/password=[^\s]+/gi, "password=***");
  return msg.slice(0, 200);
}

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

export function defaultScalperState(now = Date.now()): ScalperPersistedState {
  return {
    startedAt: now,
    paused: false,
    cash: 100,
    startEquity: 100,
    dailyKuwaitDate: kuwaitDateStr(now),
    dailyStartEquity: 100,
    dailyRealizedPnl: 0,
    dailyTargetUsd: 32,
    dailyTargetReached: false,
    scanned: 0,
    entries: 0,
    exits: 0,
    wins: 0,
    losses: 0,
    position: null,
    trades: [],
    flows: [
      {
        ts: now,
        kind: "SEED",
        symbol: "USD",
        amountUsd: 100,
        equity: 100,
        note: "Compte démo Scalper MT5 initialisé à 100,00 $",
      },
    ],
    logs: [
      {
        ts: now,
        agent: "EXÉCUTEUR",
        action: "Sonfack Desk Scalper MT5 en ligne · Solde virtuel 100,00 $ · Prix réels en direct.",
      },
    ],
    events: [],
    migrations: { [MIGRATION_FLAG]: true, [RANGE_RESET_FLAG]: true },
  };
}

/**
 * Migrate raw DB row to ScalperPersistedState.
 * One-shot migration scalperReset100_20261224 archives the old memecoin state and resets balance to $100.
 */
export function migrateToScalperState(raw: Record<string, unknown> | null, now = Date.now()): { state: ScalperPersistedState; migrated: boolean } {
  if (!raw || typeof raw !== "object") {
    return { state: defaultScalperState(now), migrated: true };
  }
  const migs = (raw.migrations && typeof raw.migrations === "object" ? raw.migrations : {}) as Record<string, boolean>;
  if (!migs[MIGRATION_FLAG]) {
    // Archive old memecoin wallet & trade history without deleting it
    const archivedMemecoin = {
      archivedAt: new Date(now).toISOString(),
      reason: "Conversion Sonfack Desk vers Scalper multi-marchés MT5 (solde réinitialisé à 100 $)",
      cash: raw.cash ?? null,
      startedAt: raw.startedAt ?? null,
      entries: raw.entries ?? 0,
      exits: raw.exits ?? 0,
      grokJournal: Array.isArray(raw.grokJournal) ? raw.grokJournal : [],
      trades: Array.isArray(raw.trades) ? raw.trades.slice(-100) : [],
      flows: Array.isArray(raw.flows) ? raw.flows.slice(-100) : [],
    };
    const fresh = defaultScalperState(now);
    fresh.migrations = { ...migs, [MIGRATION_FLAG]: true, [RANGE_RESET_FLAG]: true };
    fresh.archivedMemecoin = archivedMemecoin;
    fresh.logs.unshift({
      ts: now,
      agent: "JOURNAL",
      action: `Migration ${MIGRATION_FLAG} appliquée : historique memecoin archivé, solde virtuel réinitialisé à 100,00 $.`,
    });
    return { state: fresh, migrated: true };
  }
  if (!migs[RANGE_RESET_FLAG]) {
    // One-shot rangeReset100_20261224: archive the momentum-scalper session, reset demo balance to exactly $100.
    const prev = raw as Partial<ScalperPersistedState>;
    const openPos = prev.position ?? null;
    const archivedMomentumScalper = {
      archivedAt: new Date(now).toISOString(),
      reason: "Passage au scalping en RANGE uniquement : session scalper momentum (depuis 11h16 KWT) archivée, solde démo réinitialisé à 100,00 $",
      cash: prev.cash ?? null,
      startedAt: prev.startedAt ?? null,
      startEquity: prev.startEquity ?? null,
      dailyRealizedPnl: prev.dailyRealizedPnl ?? null,
      entries: prev.entries ?? 0,
      exits: prev.exits ?? 0,
      wins: prev.wins ?? 0,
      losses: prev.losses ?? 0,
      // open position closed by the reset (not carried over), kept here for the record
      openPositionClosedByReset: openPos
        ? { ...openPos, closedByResetAt: now, realizedInArchiveUsd: typeof openPos.pnlUsd === "number" ? openPos.pnlUsd : 0 }
        : null,
      trades: Array.isArray(prev.trades) ? prev.trades : [],
      flows: Array.isArray(prev.flows) ? prev.flows : [],
      logs: Array.isArray(prev.logs) ? prev.logs : [],
      events: Array.isArray(prev.events) ? prev.events : [],
    };
    const fresh = defaultScalperState(now);
    fresh.cash = 100;
    fresh.startEquity = 100;
    fresh.dailyStartEquity = 100;
    fresh.dailyRealizedPnl = 0;
    fresh.dailyTargetReached = false;
    fresh.dailyKuwaitDate = kuwaitDateStr(now);
    fresh.position = null;
    fresh.paused = Boolean(prev.paused);
    fresh.migrations = { ...migs, [MIGRATION_FLAG]: true, [RANGE_RESET_FLAG]: true };
    if (prev.archivedMemecoin) fresh.archivedMemecoin = prev.archivedMemecoin;
    fresh.archivedMomentumScalper = archivedMomentumScalper;
    fresh.flows[0].note = "Compte démo réinitialisé à 100,00 $ · Stratégie scalping en RANGE uniquement";
    fresh.logs.unshift({
      ts: now,
      agent: "JOURNAL",
      action: "Migration " + RANGE_RESET_FLAG + " appliquée : session scalper momentum archivée" + (openPos ? " (position " + openPos.direction + " " + openPos.symbol + " clôturée par la réinitialisation)" : "") + ", solde démo réinitialisé à 100,00 $, compteur journalier +32 $ remis à zéro.",
    });
    return { state: fresh, migrated: true };
  }

  // Already migrated: restore scalper state safely
  const base = defaultScalperState(typeof raw.startedAt === "number" ? raw.startedAt : now);
  const restored: ScalperPersistedState = {
    ...base,
    ...(raw as Partial<ScalperPersistedState>),
    paused: Boolean(raw.paused),
    cash: typeof raw.cash === "number" && Number.isFinite(raw.cash) ? raw.cash : 100,
    startEquity: typeof raw.startEquity === "number" ? raw.startEquity : 100,
    dailyTargetUsd: 32,
    trades: Array.isArray(raw.trades) ? (raw.trades as ScalperPersistedState["trades"]) : [],
    flows: Array.isArray(raw.flows) ? (raw.flows as ScalperPersistedState["flows"]) : base.flows,
    logs: Array.isArray(raw.logs) ? (raw.logs as ScalperPersistedState["logs"]) : base.logs,
    events: Array.isArray(raw.events) ? (raw.events as ScalperPersistedState["events"]) : [],
    migrations: { ...migs, [MIGRATION_FLAG]: true },
  };
  return { state: restored, migrated: false };
}

export class ScalperStore {
  readonly backend: "postgres" | "file";
  private pool: pg.Pool | null = null;
  private tableReady = false;
  private lastSavedAt: number | null = null;
  private ok = true;
  private restored = false;
  private lastError: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();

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
      this.pool.on("error", (err) => {
        this.ok = false;
        this.lastError = safeError(err);
      });
    }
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

  async load(): Promise<{ state: ScalperPersistedState; migrated: boolean }> {
    if (!this.pool) {
      try {
        const txt = await readFile(STATE_PATH, "utf8");
        const parsed = JSON.parse(txt) as Record<string, unknown>;
        this.restored = true;
        return migrateToScalperState(parsed);
      } catch {
        this.restored = false;
        return migrateToScalperState(null);
      }
    }
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        await this.ensureTable();
        const res = await this.pool.query<{ state: Record<string, unknown>; updated_at: Date }>(
          "SELECT state, updated_at FROM bot_state WHERE id = $1",
          [ROW_ID],
        );
        this.ok = true;
        this.lastError = null;
        if (res.rowCount && res.rows[0]) {
          this.restored = true;
          this.lastSavedAt = new Date(res.rows[0].updated_at).getTime();
          return migrateToScalperState(res.rows[0].state);
        }
        this.restored = false;
        return migrateToScalperState(null);
      } catch (err) {
        this.ok = false;
        this.lastError = safeError(err);
        const wait = Math.min(20_000, 2000 * attempt);
        console.error(`[scalper-persist] load failed (attempt ${attempt}): ${this.lastError}; retry in ${wait / 1000}s`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  save(state: ScalperPersistedState): Promise<boolean> {
    const snap = JSON.parse(JSON.stringify(state)) as ScalperPersistedState;
    const run = this.chain.then(() => this.doSave(snap));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async doSave(state: ScalperPersistedState): Promise<boolean> {
    try {
      if (!this.pool) {
        await mkdir(DATA_DIR, { recursive: true });
        const tmp = STATE_PATH + ".tmp";
        await writeFileFs(tmp, JSON.stringify(state), "utf8");
        await rename(tmp, STATE_PATH);
      } else {
        await this.ensureTable();
        const payload = { ...state, version: 2, engineType: "mt5-scalper", savedAt: Date.now() };
        await this.pool.query(
          `INSERT INTO bot_state (id, state, updated_at) VALUES ($1, $2::jsonb, now())
           ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
          [ROW_ID, JSON.stringify(payload)],
        );
      }
      this.lastSavedAt = Date.now();
      this.ok = true;
      this.lastError = null;
      return true;
    } catch (err) {
      this.ok = false;
      this.lastError = safeError(err);
      console.error(`[scalper-persist] save error: ${this.lastError}`);
      return false;
    }
  }

  async close(): Promise<void> {
    await this.chain.catch(() => undefined);
    if (this.pool) {
      try { await this.pool.end(); } catch { /* ignore */ }
    }
  }
}
