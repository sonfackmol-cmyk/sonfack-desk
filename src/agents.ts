import type { DeskSnapshot } from "./types.ts";
import type { ChartGeometry, EquityGeometry } from "./chart.ts";

export type DeskAgentId =
  | "CHIEF"
  | "SCOUT"
  | "RUG"
  | "WHALE"
  | "SNIPER"
  | "RISK"
  | "EXIT"
  | "SHILL"
  | "SIGNAL"
  | "JOURNAL";

export interface AgentDef {
  id: DeskAgentId;
  color: string;
  hi: string;
  lo: string;
  glow: string;
}

export const DESK_AGENTS: AgentDef[] = [
  { id: "CHIEF",   color: "#d49eff", hi: "#f6e5ff", lo: "#8c4fd9", glow: "rgba(212, 158, 255, 0.72)" },
  { id: "SCOUT",   color: "#43f0ff", hi: "#dcffff", lo: "#0999c4", glow: "rgba(67, 240, 255, 0.78)" },
  { id: "RUG",     color: "#89b4ff", hi: "#e3efff", lo: "#3c6bd6", glow: "rgba(137, 180, 255, 0.72)" },
  { id: "WHALE",   color: "#ffe066", hi: "#fff8d1", lo: "#d49415", glow: "rgba(255, 224, 102, 0.75)" },
  { id: "SNIPER",  color: "#ff6b81", hi: "#ffd6dc", lo: "#c92b49", glow: "rgba(255, 107, 129, 0.76)" },
  { id: "RISK",    color: "#3ef5a3", hi: "#d6ffeb", lo: "#0ea866", glow: "rgba(62, 245, 163, 0.80)" },
  { id: "EXIT",    color: "#c08cff", hi: "#f0e0ff", lo: "#7c3ed9", glow: "rgba(192, 140, 255, 0.74)" },
  { id: "SHILL",   color: "#57d8ff", hi: "#dcf7ff", lo: "#1986c7", glow: "rgba(87, 216, 255, 0.74)" },
  { id: "SIGNAL",  color: "#ffa654", hi: "#ffe6cc", lo: "#d46215", glow: "rgba(255, 166, 84, 0.76)" },
  { id: "JOURNAL", color: "#9ec5ff", hi: "#e8f2ff", lo: "#4f7ed1", glow: "rgba(158, 197, 255, 0.72)" },
];

export const AGENT_COLOR: Record<string, string> = Object.fromEntries(
  DESK_AGENTS.map((a) => [a.id, a.color]),
);

type MissionKind = "radar" | "check" | "veto" | "dispatch" | "target" | "stop" | "flow" | "journal" | "cluster";

interface Mission {
  agent: DeskAgentId;
  startTime: number;
  flyOutMs: number;
  holdMs: number;
  flyBackMs: number;
  fromX: number;
  fromY: number;
  ctrlOutX: number;
  ctrlOutY: number;
  targetX: number;
  targetY: number;
  tetherX: number;
  tetherY: number;
  ctrlBackX: number;
  ctrlBackY: number;
  label: string;
  kind: MissionKind;
  angry?: boolean;
  orbitAmp: number;
}

interface TrailPt {
  x: number;
  y: number;
  t: number;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  color: string;
}

interface VetoSlash {
  x: number;
  y: number;
  start: number;
  duration: number;
}

interface AgentState {
  def: AgentDef;
  index: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  homeX: number;
  homeY: number;
  padY: number;
  mission: Mission | null;
  trail: TrailPt[];
  nextBlink: number;
  blinkEnd: number;
  landRipple: number;
}

export interface StageAnchors {
  chartRect: { x: number; y: number; w: number; h: number };
  equityRect: { x: number; y: number; w: number; h: number };
  sessionRect: { x: number; y: number; w: number; h: number };
  slots: Array<{ x: number; y: number }>;
}

function quad(a: number, b: number, c: number, t: number): number {
  const mt = 1 - t;
  return mt * mt * a + 2 * mt * t * b + t * t * c;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function fmtCompactUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${Math.round(n / 1_000)}K`;
  return `$${Math.round(n)}`;
}

export class AgentChoreographer {
  private states: Map<DeskAgentId, AgentState> = new Map();
  private sparks: Spark[] = [];
  private slashes: VetoSlash[] = [];
  private lastDispatch = 0;
  private lastSnapVetoes = -1;
  private lastSnapScanned = -1;
  private lastSnapEntries = -1;
  private lastSnapExits = -1;
  private ambientCursor = 0;
  private lastTicker = "SCOUT / Scanning live Solana pairs";

  constructor() {
    const now = performance.now();
    DESK_AGENTS.forEach((def, index) => {
      const hx = 64 + index * 105;
      const hy = 958;
      this.states.set(def.id, {
        def,
        index,
        x: hx,
        y: hy,
        vx: 0,
        vy: 0,
        homeX: hx,
        homeY: hy,
        padY: hy + 26,
        mission: null,
        trail: [],
        nextBlink: now + 1200 + index * 430,
        blinkEnd: 0,
        landRipple: 0,
      });
    });
  }

  public getTicker(): string {
    return this.lastTicker;
  }

  private launch(
    agent: DeskAgentId,
    targetX: number,
    targetY: number,
    tetherX: number,
    tetherY: number,
    label: string,
    kind: MissionKind,
    now: number,
    opts?: { holdMs?: number; flyOutMs?: number; angry?: boolean; orbitAmp?: number },
  ): void {
    const st = this.states.get(agent);
    if (!st) return;
    const flyOutMs = opts?.flyOutMs ?? 480 + Math.random() * 140;
    const holdMs = opts?.holdMs ?? 1250 + Math.random() * 650;
    const flyBackMs = 500 + Math.random() * 140;
    const arcSide = (targetX >= st.homeX ? -1 : 1) * (55 + Math.random() * 75);

    st.mission = {
      agent,
      startTime: now,
      flyOutMs,
      holdMs,
      flyBackMs,
      fromX: st.x,
      fromY: st.y,
      ctrlOutX: (st.x + targetX) * 0.5 + arcSide,
      ctrlOutY: Math.min(st.y, targetY) - (60 + Math.random() * 65),
      targetX,
      targetY,
      tetherX,
      tetherY,
      ctrlBackX: (st.homeX + targetX) * 0.5 - arcSide * 0.7,
      ctrlBackY: Math.min(st.homeY, targetY) - (45 + Math.random() * 55),
      label,
      kind,
      angry: opts?.angry,
      orbitAmp: opts?.orbitAmp ?? 7,
    };

    if (kind === "veto") {
      this.slashes.push({ x: tetherX, y: tetherY, start: now + flyOutMs * 0.7, duration: 1850 });
      for (let i = 0; i < 20; i += 1) {
        const ang = (Math.PI * 2 * i) / 20 + Math.random() * 0.3;
        const spd = 1.4 + Math.random() * 3.4;
        this.sparks.push({
          x: tetherX,
          y: tetherY,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          life: 1,
          color: i % 2 === 0 ? "#ff5c77" : "#ffd089",
        });
      }
    }

    this.lastTicker = `${agent} / ${label}`;
  }

  private reactToSnapshot(
    snap: DeskSnapshot,
    anchors: StageAnchors,
    chart: ChartGeometry,
    equity: EquityGeometry,
    now: number,
  ): void {
    const cx = anchors.chartRect.x;
    const cy = anchors.chartRect.y;
    const sym = snap.active?.symbol || "SOL";

    // Real VETO event!
    if (this.lastSnapVetoes >= 0 && snap.session.vetoes > this.lastSnapVetoes) {
      this.launch(
        "RISK",
        cx + chart.lastX - 65,
        cy + chart.lastY + 6,
        cx + chart.lastX - 18,
        cy + chart.lastY,
        "VETO",
        "veto",
        now,
        { holdMs: 1900, angry: true },
      );
      this.launch(
        "JOURNAL",
        anchors.sessionRect.x + 88,
        anchors.sessionRect.y + 115,
        anchors.sessionRect.x + anchors.sessionRect.w - 30,
        anchors.sessionRect.y + 44,
        "VETO LOG",
        "journal",
        now + 120,
        { holdMs: 1400 },
      );
    }

    // Real ENTRY event!
    if (this.lastSnapEntries >= 0 && snap.session.entries > this.lastSnapEntries) {
      this.launch(
        "CHIEF",
        cx + chart.midX,
        cy + chart.midY - 26,
        cx + chart.lastX,
        cy + chart.lastY,
        "DISPATCH",
        "dispatch",
        now,
        { holdMs: 1600 },
      );
      this.launch(
        "SNIPER",
        cx + chart.lastX - 38,
        cy + chart.lastY - 34,
        cx + chart.lastX,
        cy + chart.lastY,
        `LONG ${sym}`,
        "target",
        now + 90,
        { holdMs: 1800 },
      );
    }

    // Real EXIT event!
    if (this.lastSnapExits >= 0 && snap.session.exits > this.lastSnapExits) {
      this.launch(
        "EXIT",
        cx + chart.lastX - 50,
        cy + chart.lastY - 24,
        cx + chart.lastX,
        cy + chart.lastY,
        "SOLD",
        "stop",
        now,
        { holdMs: 1800 },
      );
      this.launch(
        "JOURNAL",
        anchors.equityRect.x + equity.tipX - 24,
        anchors.equityRect.y + equity.tipY - 46,
        anchors.equityRect.x + equity.tipX,
        anchors.equityRect.y + equity.tipY,
        `$${snap.wallet.equity.toFixed(2)}`,
        "journal",
        now + 150,
        { holdMs: 1700 },
      );
    }

    // Real new pair scanned!
    if (this.lastSnapScanned >= 0 && snap.session.scanned > this.lastSnapScanned) {
      const st = this.states.get("SCOUT");
      if (st && !st.mission) {
        this.launch(
          "SCOUT",
          cx + chart.plotX + chart.plotW * 0.38,
          cy + chart.plotY + chart.plotH * 0.36,
          cx + chart.lastX,
          cy + chart.lastY,
          `SCAN ${sym}`,
          "radar",
          now,
          { holdMs: 1350 },
        );
      }
    }

    this.lastSnapVetoes = snap.session.vetoes;
    this.lastSnapScanned = snap.session.scanned;
    this.lastSnapEntries = snap.session.entries;
    this.lastSnapExits = snap.session.exits;
  }

  /**
   * Guarantees continuous, lively multi-agent va-et-vient EVERY SECOND
   * using real live values from snap (symbol, liquidity, volume, position stop/trail, equity).
   */
  private driveAmbientLoop(
    snap: DeskSnapshot,
    anchors: StageAnchors,
    chart: ChartGeometry,
    equity: EquityGeometry,
    now: number,
  ): void {
    let activeCount = 0;
    for (const st of this.states.values()) {
      if (st.mission) activeCount += 1;
    }

    // Keep 2 to 3 agents actively in flight / working on the chart at ALL times
    const desired = 3;
    const minInterval = activeCount < 2 ? 260 : 720;
    if (activeCount >= desired || now - this.lastDispatch < minInterval) return;

    const cx = anchors.chartRect.x;
    const cy = anchors.chartRect.y;
    const sym = snap.active?.symbol || "SOL";
    const liqTxt = snap.active ? fmtCompactUsd(snap.active.liquidityUsd) : "";
    const volTxt = snap.active ? fmtCompactUsd(snap.active.volumeH24) : "";

    // Pick a real candle target on the chart
    const pts = chart.candlePoints;
    const pickCandle = (frac: number) => {
      if (pts.length === 0) {
        return { x: cx + chart.plotX + chart.plotW * frac, y: cy + chart.plotY + chart.plotH * 0.45 };
      }
      const idx = Math.max(0, Math.min(pts.length - 1, Math.floor(pts.length * frac)));
      return { x: cx + pts[idx].x, y: cy + pts[idx].y };
    };

    const pos = snap.position;
    const isVeto = snap.preflight.failed || snap.scene.vetoStamp;

    const queue: Array<() => void> = [
      () => {
        const pt = pickCandle(0.32 + Math.random() * 0.35);
        this.launch("SCOUT", pt.x, Math.max(cy + 48, pt.y - 44), pt.x, pt.y, `SCAN ${sym}`, "radar", now);
      },
      () => {
        const pt = pickCandle(0.55 + Math.random() * 0.25);
        this.launch(
          "RISK",
          pt.x - 24,
          Math.max(cy + 52, pt.y - 36),
          pt.x,
          pt.y,
          isVeto ? "VETO" : pos ? "STOP WATCH" : "RISK CHECK",
          isVeto ? "veto" : "stop",
          now,
          { angry: isVeto },
        );
      },
      () => {
        const pt = pickCandle(0.42 + Math.random() * 0.24);
        this.launch("CHIEF", pt.x, Math.max(cy + 50, pt.y - 48), pt.x, pt.y, pos ? "SCORE ≥85" : "DISPATCH", "dispatch", now);
      },
      () => {
        const pt = pickCandle(0.76 + Math.random() * 0.18);
        this.launch("SIGNAL", pt.x - 16, Math.max(cy + 48, pt.y - 52), pt.x, pt.y, volTxt ? `FLOW ${volTxt}` : "FLOW", "flow", now);
      },
      () => {
        const pt = pickCandle(0.28 + Math.random() * 0.22);
        this.launch("RUG", cx + 410, cy + 78, pt.x, pt.y, "POOL CHECK", "check", now);
      },
      () => {
        const pt = pickCandle(0.84 + Math.random() * 0.12);
        this.launch(
          "SNIPER",
          pt.x - 30,
          Math.max(cy + 52, pt.y - 42),
          cx + chart.lastX,
          cy + chart.lastY,
          pos ? "ACTIVE LONG" : "QUEUED",
          "target",
          now,
        );
      },
      () => {
        const pt = pickCandle(0.62 + Math.random() * 0.22);
        const targetY = chart.stopY !== null ? cy + chart.stopY - 18 : Math.max(cy + 54, pt.y - 26);
        this.launch(
          "EXIT",
          pt.x,
          targetY,
          cx + chart.lastX,
          cy + chart.lastY,
          pos?.trailPrice ? "TRAIL STOP" : "EXIT A–F",
          "stop",
          now,
        );
      },
      () => {
        const pt = pickCandle(0.45 + Math.random() * 0.3);
        this.launch("WHALE", pt.x, Math.max(cy + 52, pt.y - 38), pt.x, pt.y, liqTxt ? `LIQ ${liqTxt}` : "WHALE FLOW", "cluster", now);
      },
      () => {
        this.launch(
          "JOURNAL",
          anchors.equityRect.x + equity.tipX - 36,
          anchors.equityRect.y + Math.max(38, equity.tipY - 46),
          anchors.equityRect.x + equity.tipX,
          anchors.equityRect.y + equity.tipY,
          `$${snap.wallet.equity.toFixed(2)}`,
          "journal",
          now,
        );
      },
      () => {
        const pt = pickCandle(0.5 + Math.random() * 0.25);
        this.launch("SHILL", pt.x, Math.max(cy + 50, pt.y - 44), pt.x, pt.y, "LIVE TICKS", "radar", now);
      },
    ];

    // Try up to queue.length items to find an idle agent
    for (let tries = 0; tries < queue.length; tries += 1) {
      const idx = (this.ambientCursor + tries) % queue.length;
      const agentOrder: DeskAgentId[] = [
        "SCOUT", "RISK", "CHIEF", "SIGNAL", "RUG", "SNIPER", "EXIT", "WHALE", "JOURNAL", "SHILL",
      ];
      const st = this.states.get(agentOrder[idx]);
      if (st && !st.mission) {
        queue[idx]();
        this.ambientCursor = (idx + 1) % queue.length;
        this.lastDispatch = now;
        break;
      }
    }
  }

  public frame(
    canvas: HTMLCanvasElement,
    snap: DeskSnapshot,
    anchors: StageAnchors,
    chart: ChartGeometry,
    equity: EquityGeometry,
    now: number,
  ): void {
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    // Canvas covers the whole dashboard: 1080x1350 on phones, the full window on desktop.
    const w = canvas.clientWidth || 1080;
    const h = canvas.clientHeight || 1350;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Update home pad positions from real DOM slots
    DESK_AGENTS.forEach((def, idx) => {
      const st = this.states.get(def.id)!;
      const slot = anchors.slots[idx];
      if (slot) {
        st.homeX = slot.x;
        st.homeY = slot.y - 44;
        st.padY = slot.y - 8;
      }
    });

    this.reactToSnapshot(snap, anchors, chart, equity, now);
    this.driveAmbientLoop(snap, anchors, chart, equity, now);

    // 1. Draw all 10 glowing elliptical hover pads in the Agent Desk
    for (const st of this.states.values()) {
      this.drawPad(ctx, st, now);
    }

    // 2. Update physics & positions for every agent
    const flyingAgents: AgentState[] = [];
    const idleAgents: AgentState[] = [];

    for (const st of this.states.values()) {
      const prevX = st.x;
      const prevY = st.y;

      if (st.mission) {
        const m = st.mission;
        const elapsed = now - m.startTime;
        const total = m.flyOutMs + m.holdMs + m.flyBackMs;

        if (elapsed >= total) {
          st.mission = null;
          st.x = st.homeX;
          st.y = st.homeY;
          st.landRipple = now;
          st.trail = [];
        } else if (elapsed < m.flyOutMs) {
          const t = easeInOutCubic(Math.max(0, elapsed / m.flyOutMs));
          st.x = quad(m.fromX, m.ctrlOutX, m.targetX, t);
          st.y = quad(m.fromY, m.ctrlOutY, m.targetY, t);
        } else if (elapsed < m.flyOutMs + m.holdMs) {
          const ht = (elapsed - m.flyOutMs) * 0.0045;
          st.x = m.targetX + Math.cos(ht) * m.orbitAmp;
          st.y = m.targetY + Math.sin(ht * 1.4) * (m.orbitAmp * 0.65);
        } else {
          const t = easeInOutCubic((elapsed - m.flyOutMs - m.holdMs) / m.flyBackMs);
          st.x = quad(m.targetX, m.ctrlBackX, st.homeX, t);
          st.y = quad(m.targetY, m.ctrlBackY, st.homeY, t);
        }

        st.trail.push({ x: st.x, y: st.y, t: now });
        if (st.trail.length > 18) st.trail.shift();
        flyingAgents.push(st);
      } else {
        // Continuous lively idle bobbing (NEVER static!)
        const bob = Math.sin(now * 0.0038 + st.index * 0.75) * 5.5;
        st.x = st.homeX;
        st.y = st.homeY + bob;
        st.trail = [];
        idleAgents.push(st);
      }

      st.vx = st.x - prevX;
      st.vy = st.y - prevY;

      // Blink timer
      if (now >= st.nextBlink) {
        st.blinkEnd = now + 130;
        st.nextBlink = now + 2400 + Math.random() * 3200;
      }
    }

    // 3. Draw active neon red X veto slashes + sparks
    this.drawSlashesAndSparks(ctx, now);

    // 4. Draw idle agents on their pads first
    for (const st of idleAgents) {
      this.drawOrb(ctx, st, now, false);
    }

    // 5. Draw flying agents' trails, tethers, action rings, orbs, and badges ON TOP of everything
    for (const st of flyingAgents) {
      this.drawFlightFx(ctx, st, now);
    }
    for (const st of flyingAgents) {
      this.drawOrb(ctx, st, now, true);
      this.drawBadge(ctx, st, now);
    }
  }

  private drawPad(ctx: CanvasRenderingContext2D, st: AgentState, now: number): void {
    const away = Boolean(st.mission);
    const pulse = 0.5 + 0.5 * Math.sin(now * 0.004 + st.index);

    ctx.save();
    // Outer soft ellipse
    ctx.beginPath();
    ctx.ellipse(st.homeX, st.padY, 48, 11, 0, 0, Math.PI * 2);
    ctx.fillStyle = away ? "rgba(18, 26, 48, 0.45)" : "rgba(16, 22, 42, 0.65)";
    ctx.fill();
    ctx.strokeStyle = st.def.color;
    ctx.globalAlpha = away ? 0.45 + pulse * 0.2 : 0.62;
    ctx.lineWidth = away ? 1.8 : 1.5;
    ctx.shadowColor = st.def.glow;
    ctx.shadowBlur = away ? 14 : 10;
    ctx.stroke();

    // Inner glowing ring
    ctx.beginPath();
    ctx.ellipse(st.homeX, st.padY, 30, 6.5, 0, 0, Math.PI * 2);
    ctx.globalAlpha = away ? 0.35 : 0.5;
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // Center glowing dot when agent is out flying (exact video detail!)
    if (away) {
      ctx.beginPath();
      ctx.arc(st.homeX, st.padY - 20, 4.5 + pulse * 2.5, 0, Math.PI * 2);
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = st.def.color;
      ctx.shadowBlur = 16;
      ctx.fill();
    }

    // Landing ripple wave
    if (st.landRipple > 0 && now - st.landRipple < 550) {
      const p = (now - st.landRipple) / 550;
      ctx.beginPath();
      ctx.ellipse(st.homeX, st.padY, 36 + p * 26, 9 + p * 8, 0, 0, Math.PI * 2);
      ctx.globalAlpha = (1 - p) * 0.75;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawFlightFx(ctx: CanvasRenderingContext2D, st: AgentState, now: number): void {
    const m = st.mission;
    if (!m) return;
    const elapsed = now - m.startTime;
    const inHold = elapsed >= m.flyOutMs && elapsed < m.flyOutMs + m.holdMs;

    ctx.save();

    // Glowing curved motion ribbon trail
    if (st.trail.length > 2) {
      for (let i = 1; i < st.trail.length; i += 1) {
        const p0 = st.trail[i - 1];
        const p1 = st.trail[i];
        const frac = i / st.trail.length;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.strokeStyle = st.def.color;
        ctx.globalAlpha = frac * 0.42;
        ctx.lineWidth = 1.5 + frac * 5;
        ctx.lineCap = "round";
        ctx.stroke();
      }
    }

    // Thin glowing tether beam to target candle / equity node
    ctx.beginPath();
    ctx.moveTo(st.x, st.y);
    ctx.lineTo(m.tetherX, m.tetherY);
    ctx.strokeStyle = st.def.color;
    ctx.globalAlpha = inHold ? 0.55 : 0.25;
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 5]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Glowing contact dot at tether target
    ctx.beginPath();
    ctx.arc(m.tetherX, m.tetherY, inHold ? 4.5 : 3, 0, Math.PI * 2);
    ctx.fillStyle = st.def.color;
    ctx.globalAlpha = inHold ? 0.85 : 0.4;
    ctx.fill();

    // Action-specific holographic rings when hovering at target
    if (inHold) {
      const p = ((elapsed - m.flyOutMs) % 750) / 750;
      if (m.kind === "radar" || m.kind === "flow" || m.kind === "cluster") {
        ctx.beginPath();
        ctx.arc(st.x, st.y, 32 + p * 46, 0, Math.PI * 2);
        ctx.strokeStyle = st.def.color;
        ctx.globalAlpha = (1 - p) * 0.65;
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (m.kind === "target") {
        // Crosshair reticle on live candle
        const rx = m.tetherX;
        const ry = m.tetherY;
        const rr = 18 + Math.sin(now * 0.01) * 3;
        ctx.strokeStyle = "#ff6b81";
        ctx.globalAlpha = 0.82;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(rx, ry, rr, 0, Math.PI * 2);
        ctx.moveTo(rx - rr - 7, ry);
        ctx.lineTo(rx + rr + 7, ry);
        ctx.moveTo(rx, ry - rr - 7);
        ctx.lineTo(rx, ry + rr + 7);
        ctx.stroke();
      } else if (m.kind === "dispatch" || m.kind === "check" || m.kind === "stop") {
        ctx.beginPath();
        ctx.arc(st.x, st.y, 36 + p * 22, 0, Math.PI * 2);
        ctx.strokeStyle = st.def.color;
        ctx.globalAlpha = (1 - p) * 0.55;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  private drawOrb(ctx: CanvasRenderingContext2D, st: AgentState, now: number, flying: boolean): void {
    const r = flying ? 45 : 38;
    const speed = Math.hypot(st.vx, st.vy);
    const stretch = flying ? Math.min(0.18, speed * 0.012) : 0;
    const angle = flying && speed > 1.2 ? Math.atan2(st.vy, st.vx) : Math.sin(now * 0.0028 + st.index) * 0.14;

    ctx.save();
    ctx.translate(st.x, st.y);

    // Outer ambient bloom
    const bloom = ctx.createRadialGradient(0, 0, r * 0.4, 0, 0, r * 1.9);
    bloom.addColorStop(0, st.def.glow);
    bloom.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = bloom;
    ctx.globalAlpha = flying ? 0.55 : 0.28;
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.9, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    // Squash & stretch during flight
    if (stretch > 0.01) {
      ctx.rotate(angle);
      ctx.scale(1 + stretch, 1 - stretch * 0.65);
      ctx.rotate(-angle);
    }

    // 3D glossy sphere body
    const grad = ctx.createRadialGradient(-r * 0.34, -r * 0.36, r * 0.08, 0, 0, r);
    grad.addColorStop(0, st.def.hi);
    grad.addColorStop(0.45, st.def.color);
    grad.addColorStop(0.88, st.def.lo);
    grad.addColorStop(1, "#12182d");

    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fillStyle = grad;
    ctx.fill();

    // Subtle crisp rim highlight
    ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Specular glossy crescent top-left
    ctx.beginPath();
    ctx.ellipse(-r * 0.28, -r * 0.36, r * 0.28, r * 0.14, -0.55, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(255, 255, 255, 0.58)";
    ctx.fill();

    // Expressive tilted pill eyes (exact video signature!)
    const lookX = flying ? Math.max(-4, Math.min(4, st.vx * 0.35)) : Math.sin(now * 0.0018 + st.index) * 2.2;
    const lookY = flying ? Math.max(-3, Math.min(3, st.vy * 0.25)) : -1;
    const headTilt = flying ? Math.max(-0.35, Math.min(0.35, st.vx * 0.025)) : Math.sin(now * 0.0024 + st.index) * 0.18;
    const blinking = now < st.blinkEnd;
    const angry = Boolean(st.mission?.angry);

    ctx.rotate(headTilt);
    ctx.fillStyle = "#101624";
    const eyeSep = r * 0.23;
    const eyeW = r * 0.115;
    const eyeH = blinking ? 1.8 : r * 0.28;

    for (const dir of [-1, 1]) {
      ctx.save();
      ctx.translate(lookX + dir * eyeSep, lookY + r * 0.05);
      if (angry && !blinking) ctx.rotate(dir * 0.28);
      ctx.beginPath();
      ctx.roundRect(-eyeW / 2, -eyeH / 2, eyeW, eyeH, eyeW);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }

  private drawBadge(ctx: CanvasRenderingContext2D, st: AgentState, now: number): void {
    const m = st.mission;
    if (!m) return;
    const elapsed = now - m.startTime;
    // Show badge smoothly once flying out and during hold
    const alpha =
      elapsed < 180
        ? elapsed / 180
        : elapsed > m.flyOutMs + m.holdMs
          ? Math.max(0, 1 - (elapsed - m.flyOutMs - m.holdMs) / 260)
          : 1;
    if (alpha <= 0.02) return;

    const text = m.label;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = "700 12px 'JetBrains Mono', monospace";
    const tw = ctx.measureText(text).width;
    const bw = tw + 26;
    const bh = 24;
    const bx = Math.max(16, Math.min((ctx.canvas.clientWidth || 1080) - bw - 16, st.x - bw / 2));
    const by = st.y + 40;

    ctx.fillStyle = "rgba(13, 18, 36, 0.92)";
    ctx.strokeStyle = m.kind === "veto" ? "#ff5c77" : st.def.color;
    ctx.lineWidth = 1.4;
    ctx.shadowColor = m.kind === "veto" ? "rgba(255, 92, 119, 0.55)" : st.def.glow;
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 7);
    ctx.fill();
    ctx.stroke();

    ctx.shadowBlur = 0;
    // Small colored dot inside pill
    ctx.fillStyle = m.kind === "veto" ? "#ff5c77" : st.def.color;
    ctx.beginPath();
    ctx.arc(bx + 10, by + bh / 2, 3, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#eef4ff";
    ctx.textBaseline = "middle";
    ctx.fillText(text, bx + 18, by + bh / 2 + 0.5);
    ctx.restore();
  }

  private drawSlashesAndSparks(ctx: CanvasRenderingContext2D, now: number): void {
    // Glowing neon red X veto stamp (exact match to frames b_011 - b_013!)
    this.slashes = this.slashes.filter((s) => now - s.start < s.duration);
    for (const s of this.slashes) {
      if (now < s.start) continue;
      const p = (now - s.start) / s.duration;
      const alpha = p < 0.15 ? p / 0.15 : Math.max(0, 1 - (p - 0.55) / 0.45);
      const sz = 44;
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = "#ff5c77";
      ctx.lineWidth = 4;
      ctx.lineCap = "round";
      ctx.shadowColor = "rgba(255, 70, 105, 0.9)";
      ctx.shadowBlur = 18;
      ctx.beginPath();
      ctx.moveTo(s.x - sz * 0.55, s.y - sz);
      ctx.lineTo(s.x + sz * 0.55, s.y + sz);
      ctx.moveTo(s.x + sz * 0.55, s.y - sz);
      ctx.lineTo(s.x - sz * 0.55, s.y + sz);
      ctx.stroke();
      ctx.restore();
    }

    // Spark particles
    this.sparks = this.sparks.filter((sp) => sp.life > 0.04);
    for (const sp of this.sparks) {
      sp.x += sp.vx;
      sp.y += sp.vy;
      sp.vx *= 0.95;
      sp.vy *= 0.95;
      sp.life *= 0.93;
      ctx.save();
      ctx.globalAlpha = sp.life;
      ctx.fillStyle = sp.color;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, 2.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
}
