import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { ScalperEngine } from "./scalperEngine.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const PORT = Number(process.env.PORT) || 8787;

const engine = new ScalperEngine();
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
  res.status(200).json({ ok: true, live: true, name: "Sonfack Desk", engineType: "mt5-scalper" });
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
    engineType: "mt5-scalper",
    events: engine.eventsSince(since),
  });
});

app.get("/api/summary", (req, res) => {
  const hRaw = typeof req.query.hours === "string" ? Number(req.query.hours) : 1;
  const hours = Number.isFinite(hRaw) && hRaw > 0 ? hRaw : 1;
  res.json(engine.summary(hours));
});

app.get("/api/snapshot", (_req, res) => {
  res.json(engine.snapshot());
});

app.post("/api/control", (req, res) => {
  const body = (req.body ?? {}) as { paused?: boolean; check?: boolean; symbol?: string };
  if (typeof body.paused === "boolean") engine.setPaused(body.paused);
  if (typeof body.symbol === "string") engine.selectSymbol(body.symbol);
  if (body.check) engine.requestScan();
  res.json({ ok: true, paused: engine.status().paused });
});

// Memecoin engine is disabled: prevent any legacy routine from trading or sharing the wallet.
app.use("/api/grok", (_req, res) => {
  res.status(410).json({
    ok: false,
    disabled: true,
    error: "Moteur memecoin désactivé : Sonfack Desk fonctionne désormais en mode Scalper MT5 multi-marchés (Or, Indices, Forex).",
  });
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
      const msg = JSON.parse(String(raw)) as { type?: string; paused?: boolean; symbol?: string };
      if (msg.type === "pause" && typeof msg.paused === "boolean") engine.setPaused(msg.paused);
      if (msg.type === "check") engine.requestScan();
      if (msg.type === "select" && typeof msg.symbol === "string") engine.selectSymbol(msg.symbol);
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
  console.log(`Sonfack Desk Scalper MT5 live on http://0.0.0.0:${PORT}`);
});

await engine.start();
engineReady = true;

let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: saving scalper state before exit`);
  const force = setTimeout(() => process.exit(0), 15_000);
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

function sessionLeaderPid(): number | null {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const session = Number(fields[3]);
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
      void gracefulShutdown("Start process exited");
    }
  }, 250);
  leaderWatch.unref();
}

const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/+$/, "");
if (RENDER_EXTERNAL_URL) {
  const keepAlive = async (): Promise<void> => {
    try {
      const res = await fetch(RENDER_EXTERNAL_URL + "/api/health", { headers: { "User-Agent": "SonfackDesk-KeepAlive/2.0" } });
      console.log("Keep-alive ping " + res.status);
    } catch (err) {
      console.warn("Keep-alive ping failed:", err instanceof Error ? err.message : err);
    }
  };
  setInterval(() => void keepAlive(), 5 * 60 * 1000).unref();
}
