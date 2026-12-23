import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { DeskEngine } from "./engine.ts";
import { grokTokenConfigured, grokTokenOk } from "./grok.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const PORT = Number(process.env.PORT) || 8787;

const engine = new DeskEngine();
let engineReady = false;
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-grok-token");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

app.get("/api/health", (_req, res) => {
  res.status(200).json({ ok: true, live: true, name: "Sonfack Desk" });
});

app.use("/api", (req, res, next) => {
  if (!engineReady && req.path !== "/health") {
    res.status(503).json({ ok: false, starting: true, name: "Sonfack Desk" });
    return;
  }
  next();
});

app.get("/api/status", (_req, res) => {
  res.json(engine.status());
});

app.get("/api/events", (req, res) => {
  const sinceRaw = typeof req.query.since === "string" ? Number(req.query.since) : 0;
  const since = Number.isFinite(sinceRaw) ? sinceRaw : 0;
  res.json({
    since,
    serverTime: Date.now(),
    events: engine.eventsSince(since),
  });
});

app.get("/api/snapshot", (_req, res) => {
  res.json(engine.snapshot());
});

app.post("/api/control", (req, res) => {
  const body = req.body as { paused?: boolean; check?: boolean };
  if (typeof body.paused === "boolean") engine.setPaused(body.paused);
  if (body.check) engine.requestCheck();
  res.json({ ok: true, paused: engine.status().paused });
});


// Grok Bot manual trading API (token-protected via header x-grok-token = GROK_TRADE_TOKEN).
app.use("/api/grok", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (!grokTokenConfigured()) {
    res.status(503).json({ ok: false, error: "GROK_TRADE_TOKEN not configured" });
    return;
  }
  if (!grokTokenOk(req.header("x-grok-token"))) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return;
  }
  next();
});

app.get("/api/grok/market", async (req, res) => {
  try {
    const q = req.query;
    const out = await engine.grokMarket({
      candles: q.candles !== "0",
      risk: q.risk !== "0",
      limit: typeof q.limit === "string" ? Number(q.limit) || 40 : 40,
    });
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : "market error" });
  }
});

app.post("/api/grok/buy", async (req, res) => {
  try {
    const r = await engine.grokBuy((req.body ?? {}) as Record<string, unknown>);
    res.status(r.status).json(r.body);
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : "buy error" });
  }
});

app.post("/api/grok/sell", async (req, res) => {
  try {
    const r = await engine.grokSell((req.body ?? {}) as Record<string, unknown>);
    res.status(r.status).json(r.body);
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : "sell error" });
  }
});

app.get("/api/grok/journal", (req, res) => {
  const raw = typeof req.query.since === "string" ? req.query.since : "";
  let since = 0;
  if (raw) {
    const n = Number(raw);
    since = Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(raw) || 0;
  }
  res.json(engine.grokJournal(since));
});

app.use(express.static(DIST, { index: false, maxAge: "1h" }));
app.use(express.static(path.join(ROOT, "public"), { index: false, maxAge: "1h" }));

app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api") || req.path.startsWith("/ws")) {
    next();
    return;
  }
  res.sendFile(path.join(DIST, "index.html"), (err) => {
    if (err) next(err);
  });
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

function send(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

wss.on("connection", (ws) => {
  if (engineReady) send(ws, { type: "state", payload: engine.snapshot() });
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as { type?: string; paused?: boolean };
      if (msg.type === "pause" && typeof msg.paused === "boolean") engine.setPaused(msg.paused);
      if (msg.type === "check") engine.requestCheck();
    } catch {
      send(ws, { type: "error", payload: "bad message" });
    }
  });
});

engine.onUpdate((snap) => {
  const packet = JSON.stringify({ type: "state", payload: snap });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(packet);
  }
});

process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection recovered:", err);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception recovered:", err);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Sonfack Desk Advanced live on http://0.0.0.0:${PORT}`);
});

await engine.start();
engineReady = true;

// Graceful shutdown (Render sends SIGTERM on deploys/restarts): flush state before exiting.
let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: saving state before exit`);
  const force = setTimeout(() => {
    console.error("Shutdown flush timed out; exiting");
    process.exit(0);
  }, 20_000);
  force.unref();
  try {
    await engine.shutdown();
  } catch (err) {
    console.error("Shutdown flush error:", err instanceof Error ? err.message : err);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

// Render starts the service with `npm start`, and npm does not forward SIGTERM to the
// node process: npm just exits and the server keeps running until it is killed.
// The npm process is the session leader, so watch it and flush state when it disappears.
function sessionLeaderPid(): number | null {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const session = Number(fields[3]); // pid, ppid, pgrp, session
    return Number.isFinite(session) && session > 0 ? session : null;
  } catch {
    return null;
  }
}
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
const leaderPid = sessionLeaderPid();
if (leaderPid && leaderPid !== process.pid && processAlive(leaderPid)) {
  const leaderWatch = setInterval(() => {
    if (!processAlive(leaderPid)) {
      clearInterval(leaderWatch);
      void gracefulShutdown("Start process (session leader) exited");
    }
  }, 250);
  leaderWatch.unref();
}


// Keep-alive on Render: ping our own public health endpoint every 5 minutes so the
// free web service receives inbound traffic and does not spin down.
const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/+$/, "");
if (RENDER_EXTERNAL_URL) {
  const keepAlive = async (): Promise<void> => {
    try {
      const res = await fetch(RENDER_EXTERNAL_URL + "/api/health", { headers: { "User-Agent": "SonfackDesk-KeepAlive/1.0" } });
      console.log("Keep-alive ping " + res.status);
    } catch (err) {
      console.warn("Keep-alive ping failed:", err instanceof Error ? err.message : err);
    }
  };
  setInterval(() => void keepAlive(), 5 * 60 * 1000).unref();
  console.log("Keep-alive enabled for " + RENDER_EXTERNAL_URL);
}
