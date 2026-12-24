import type { ScalperSnapshot } from "./types.ts";
import type { ChartGeometry, EquityGeometry } from "./chart.ts";

export type DeskAgentId =
  | "ANALYSTE"
  | "EXÉCUTEUR"
  | "RISQUE"
  | "FLUX"
  | "SORTIE"
  | "JOURNAL";

export interface AgentDef {
  id: DeskAgentId;
  color: string;
  hi: string;
  lo: string;
  glow: string;
}

export const DESK_AGENTS: AgentDef[] = [
  { id: "ANALYSTE",  color: "#43f0ff", hi: "#dcffff", lo: "#0999c4", glow: "rgba(67, 240, 255, 0.78)" },
  { id: "EXÉCUTEUR", color: "#3ef5a3", hi: "#d6ffeb", lo: "#0ea866", glow: "rgba(62, 245, 163, 0.80)" },
  { id: "RISQUE",    color: "#ffd166", hi: "#fff6d6", lo: "#d49415", glow: "rgba(255, 209, 102, 0.75)" },
  { id: "FLUX",      color: "#89b4ff", hi: "#e3efff", lo: "#3c6bd6", glow: "rgba(137, 180, 255, 0.72)" },
  { id: "SORTIE",    color: "#d49eff", hi: "#f6e5ff", lo: "#8c4fd9", glow: "rgba(212, 158, 255, 0.74)" },
  { id: "JOURNAL",   color: "#ffa654", hi: "#ffe6cc", lo: "#d46215", glow: "rgba(255, 166, 84, 0.74)" },
];

export const AGENT_COLOR: Record<string, string> = Object.fromEntries(
  DESK_AGENTS.map((a) => [a.id, a.color]),
);

export interface StageAnchors {
  chartRect: { x: number; y: number; w: number; h: number };
  equityRect: { x: number; y: number; w: number; h: number };
  sessionRect: { x: number; y: number; w: number; h: number };
  slots: Array<{ x: number; y: number }>;
}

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
}

interface AgentState {
  def: AgentDef;
  homeX: number;
  homeY: number;
  x: number;
  y: number;
  mission: Mission | null;
  trail: Array<{ x: number; y: number; t: number }>;
}

function quad(t: number, p0: number, p1: number, p2: number): number {
  const u = 1 - t;
  return u * u * p0 + 2 * u * t * p1 + t * t * p2;
}

function ease(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

export class AgentChoreographer {
  private states = new Map<DeskAgentId, AgentState>();
  private lastLaunch = 0;
  private lastEntries = 0;
  private lastExits = 0;
  private lastTicker = "ANALYSTE / Scan temps réel des marchés";

  constructor() {
    DESK_AGENTS.forEach((def, idx) => {
      this.states.set(def.id, {
        def,
        homeX: 140 + idx * 160,
        homeY: 960,
        x: 140 + idx * 160,
        y: 960,
        mission: null,
        trail: [],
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
    now: number,
    holdMs = 1500,
  ): void {
    const st = this.states.get(agent);
    if (!st || st.mission) return;
    const arc = (targetX >= st.homeX ? -1 : 1) * 70;
    st.mission = {
      agent,
      startTime: now,
      flyOutMs: 520,
      holdMs,
      flyBackMs: 520,
      fromX: st.homeX,
      fromY: st.homeY,
      ctrlOutX: (st.homeX + targetX) * 0.5 + arc,
      ctrlOutY: Math.min(st.homeY, targetY) - 65,
      targetX,
      targetY,
      tetherX,
      tetherY,
      ctrlBackX: (st.homeX + targetX) * 0.5 - arc * 0.6,
      ctrlBackY: Math.min(st.homeY, targetY) - 40,
      label,
    };
    this.lastTicker = `${agent} / ${label}`;
  }

  public frame(
    canvas: HTMLCanvasElement,
    snap: ScalperSnapshot,
    anchors: StageAnchors,
    chart: ChartGeometry,
    equity: EquityGeometry,
    now: number,
  ): void {
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    const w = canvas.clientWidth || 1080;
    const h = canvas.clientHeight || 1350;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    DESK_AGENTS.forEach((def, idx) => {
      const st = this.states.get(def.id)!;
      const slot = anchors.slots[idx];
      if (slot) {
        st.homeX = slot.x;
        st.homeY = slot.y;
      }
    });

    const cx = anchors.chartRect.x + chart.lastX;
    const cy = anchors.chartRect.y + chart.lastY;
    const eqX = anchors.equityRect.x + equity.tipX;
    const eqY = anchors.equityRect.y + equity.tipY;

    // Trigger event-driven missions
    if (snap.session.entries > this.lastEntries && snap.position) {
      this.lastEntries = snap.session.entries;
      this.launch("EXÉCUTEUR", cx - 36, cy - 28, cx, cy, `Entrée ${snap.position.direction} ${snap.position.symbol}`, now, 2200);
      this.launch("RISQUE", cx + 42, cy - 18, cx, cy, "TP +1,75 $ / SL -1,75 $ armés", now, 1800);
    }
    if (snap.session.exits > this.lastExits) {
      this.lastExits = snap.session.exits;
      this.launch("SORTIE", cx, cy - 26, cx, cy, "Clôture scalp au marché", now, 1800);
      this.launch("JOURNAL", eqX, eqY - 22, eqX, eqY, `Solde ${snap.wallet.equity.toFixed(2)} $`, now, 1800);
    }

    // Continuous dual-agent choreography: ANALYSTE scans while EXÉCUTEUR manages!
    if (now - this.lastLaunch > 1700 && !snap.paused) {
      this.lastLaunch = now;
      if (snap.position) {
        const stopTargetY = chart.stopY != null ? anchors.chartRect.y + chart.stopY : cy + 28;
        this.launch(
          "EXÉCUTEUR",
          cx - 34,
          cy - 22,
          cx,
          cy,
          `Gère ${snap.position.symbol} (${snap.position.pnlUsd >= 0 ? "+" : ""}${snap.position.pnlUsd.toFixed(2)} $)`,
          now,
          1700,
        );
        this.launch(
          "ANALYSTE",
          anchors.chartRect.x + chart.midX - 60,
          anchors.chartRect.y + chart.midY - 35,
          anchors.chartRect.x + chart.midX,
          anchors.chartRect.y + chart.midY,
          snap.nextProposal
            ? `Prépare ${snap.nextProposal.direction} ${snap.nextProposal.symbol} (${snap.nextProposal.score}/100)`
            : "Scan 8 marchés en parallèle",
          now,
          1700,
        );
        if (Math.random() > 0.55) {
          this.launch("SORTIE", cx + 45, stopTargetY - 14, cx, stopTargetY, "Surveillance TP / SL / 2m30", now, 1500);
        }
      } else {
        const pool: DeskAgentId[] = ["ANALYSTE", "FLUX", "RISQUE"];
        const pick = pool[Math.floor((now / 1700) % pool.length)];
        const pt = chart.candlePoints.length > 0
          ? chart.candlePoints[Math.floor(chart.candlePoints.length * (0.45 + Math.random() * 0.45))]
          : { x: chart.midX, y: chart.midY };
        const tx = anchors.chartRect.x + pt.x;
        const ty = anchors.chartRect.y + pt.y;
        const msg =
          pick === "ANALYSTE"
            ? snap.nextProposal
              ? `Signal prêt : ${snap.nextProposal.direction} ${snap.nextProposal.symbol}`
              : "Analyse EMA 9/21 + RSI 7"
            : pick === "FLUX"
              ? `Flux direct ${snap.feed.liveSymbols}/${snap.feed.totalSymbols} marchés`
              : "Vérif spread & garde-fou";
        this.launch(pick, tx, ty - 28, tx, ty, msg, now, 1500);
      }
    }

    // Draw all agents
    for (const st of this.states.values()) {
      const m = st.mission;
      let hovering = false;
      if (m) {
        const elapsed = now - m.startTime;
        const total = m.flyOutMs + m.holdMs + m.flyBackMs;
        if (elapsed >= total) {
          st.mission = null;
          st.x = st.homeX;
          st.y = st.homeY;
        } else if (elapsed < m.flyOutMs) {
          const t = ease(elapsed / m.flyOutMs);
          st.x = quad(t, m.fromX, m.ctrlOutX, m.targetX);
          st.y = quad(t, m.fromY, m.ctrlOutY, m.targetY);
        } else if (elapsed < m.flyOutMs + m.holdMs) {
          hovering = true;
          const phase = (elapsed - m.flyOutMs) / 280;
          st.x = m.targetX + Math.cos(phase) * 7;
          st.y = m.targetY + Math.sin(phase * 1.3) * 5;
        } else {
          const t = ease((elapsed - m.flyOutMs - m.holdMs) / m.flyBackMs);
          st.x = quad(t, m.targetX, m.ctrlBackX, st.homeX);
          st.y = quad(t, m.targetY, m.ctrlBackY, st.homeY);
        }
        st.trail.push({ x: st.x, y: st.y, t: now });
        st.trail = st.trail.filter((p) => now - p.t < 420);
      } else {
        const bob = Math.sin(now / 420 + st.homeX * 0.01) * 3;
        st.x = st.homeX;
        st.y = st.homeY + bob;
        st.trail = [];
      }

      // Draw tether & label while hovering on chart
      if (m && hovering) {
        ctx.save();
        ctx.strokeStyle = st.def.glow;
        ctx.setLineDash([3, 4]);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(st.x, st.y + 8);
        ctx.lineTo(m.tetherX, m.tetherY);
        ctx.stroke();
        ctx.setLineDash([]);

        // Radar ring at tether
        const rr = 6 + ((now % 900) / 900) * 14;
        ctx.beginPath();
        ctx.arc(m.tetherX, m.tetherY, rr, 0, Math.PI * 2);
        ctx.strokeStyle = st.def.color;
        ctx.globalAlpha = 1 - (rr - 6) / 14;
        ctx.stroke();
        ctx.globalAlpha = 1;

        // Floating pill label
        ctx.font = "700 10px 'Inter', sans-serif";
        const tw = ctx.measureText(m.label).width;
        const bx = st.x - tw / 2 - 7;
        const by = st.y - 34;
        ctx.fillStyle = "rgba(11, 14, 26, 0.88)";
        ctx.strokeStyle = st.def.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(bx, by, tw + 14, 17, 5);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = st.def.hi;
        ctx.textAlign = "center";
        ctx.fillText(m.label, st.x, by + 11.5);
        ctx.textAlign = "left";
        ctx.restore();
      }

      // Trail
      if (st.trail.length > 2) {
        ctx.save();
        ctx.strokeStyle = st.def.color;
        ctx.lineWidth = 2.2;
        ctx.globalAlpha = 0.45;
        ctx.beginPath();
        st.trail.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.stroke();
        ctx.restore();
      }

      // Glowing cyber mascot body
      ctx.save();
      ctx.translate(st.x, st.y);
      ctx.shadowColor = st.def.glow;
      ctx.shadowBlur = m ? 16 : 9;

      // Wings when flying
      if (m) {
        const flap = Math.sin(now / 65) * 6;
        ctx.strokeStyle = st.def.hi;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(-10, 0);
        ctx.lineTo(-20, -6 + flap);
        ctx.moveTo(10, 0);
        ctx.lineTo(20, -6 + flap);
        ctx.stroke();
      }

      // Head orb
      const grad = ctx.createRadialGradient(-3, -4, 2, 0, 0, 13);
      grad.addColorStop(0, st.def.hi);
      grad.addColorStop(0.55, st.def.color);
      grad.addColorStop(1, st.def.lo);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, 11.5, 0, Math.PI * 2);
      ctx.fill();

      // Visor & eyes
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#0b0e1a";
      ctx.beginPath();
      ctx.roundRect(-7.5, -3.5, 15, 7, 3.5);
      ctx.fill();
      ctx.fillStyle = st.def.hi;
      ctx.beginPath();
      ctx.arc(-3.2, 0, 1.8, 0, Math.PI * 2);
      ctx.arc(3.2, 0, 1.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }
}
