import type { AgentId, DeskSnapshot } from "./types.ts";

export const AGENT_META: Record<
  AgentId,
  { name: string; color: string; label: string }
> = {
  TOKEN: { name: "TOKEN", color: "#00E5FF", label: "TKN" },
  SCOUT: { name: "SCOUT", color: "#38BDF8", label: "SCT" },
  RISK: { name: "RISK", color: "#22C55E", label: "RSK" },
  CHIEF: { name: "CHIEF", color: "#FB923C", label: "CHF" },
  RUG: { name: "RUG", color: "#FACC15", label: "RUG" },
  WAIT: { name: "WAIT", color: "#FF3B6B", label: "WAIT" },
  EXIT: { name: "EXIT", color: "#67E8F9", label: "EXIT" },
  SHILL: { name: "SHILL", color: "#3B82F6", label: "SHL" },
  SIGNAL: { name: "SIGNAL", color: "#22C55E", label: "SIG" },
  JOURNAL: { name: "JOURNAL", color: "#A855F7", label: "J" },
  WHALE: { name: "WHALE", color: "#2563EB", label: "WHL" },
  SNIPER: { name: "SNIPER", color: "#F472B6", label: "SNP" },
  DISPATCH: { name: "DISPATCH", color: "#A855F7", label: "DSP" },
};

export const AGENT_ORDER: AgentId[] = [
  "TOKEN",
  "SCOUT",
  "RISK",
  "CHIEF",
  "RUG",
  "WAIT",
  "EXIT",
  "SHILL",
  "SIGNAL",
  "JOURNAL",
  "WHALE",
  "SNIPER",
  "DISPATCH",
];

function eyes(kind: AgentId): string {
  if (kind === "RUG") {
    return `<path d="M18 22 l6 6 M24 22 l-6 6" stroke="#111" stroke-width="2"/><path d="M32 22 l6 6 M38 22 l-6 6" stroke="#111" stroke-width="2"/><path d="M20 36 q8 6 16 0" fill="none" stroke="#111" stroke-width="2"/>`;
  }
  if (kind === "SNIPER") {
    return `<circle cx="22" cy="25" r="3" fill="#111"/><circle cx="36" cy="25" r="7" fill="none" stroke="#111" stroke-width="1.6"/><path d="M36 16 v18 M27 25 h18" stroke="#111" stroke-width="1.2"/>`;
  }
  return `<circle cx="22" cy="25" r="3.2" fill="#111"/><circle cx="36" cy="25" r="3.2" fill="#111"/><circle cx="23" cy="24" r="1" fill="#fff"/><circle cx="37" cy="24" r="1" fill="#fff"/>`;
}

function prop(kind: AgentId): string {
  switch (kind) {
    case "SCOUT":
      return `<rect x="14" y="8" width="12" height="8" rx="2" fill="#111"/><rect x="30" y="8" width="12" height="8" rx="2" fill="#111"/><rect x="25" y="10" width="6" height="3" fill="#111"/>`;
    case "RISK":
      return `<path d="M28 4 l12 5 v8 c0 8-6 12-12 14-6-2-12-6-12-14V9z" fill="#fff" opacity="0.9"/>`;
    case "CHIEF":
      return `<ellipse cx="28" cy="10" rx="14" ry="6" fill="#fff"/><rect x="18" y="8" width="20" height="8" rx="3" fill="#fff"/>`;
    case "SHILL":
      return `<path d="M40 18 l12-6 v16 l-12-6z" fill="#dbeafe"/><rect x="34" y="18" width="8" height="8" fill="#93c5fd"/>`;
    case "SIGNAL":
      return `<path d="M28 8 v-6" stroke="#bbf7d0" stroke-width="2"/><circle cx="28" cy="2" r="2.4" fill="#bbf7d0"/>`;
    case "JOURNAL":
      return `<rect x="38" y="28" width="12" height="14" rx="1" fill="#f5d0fe"/><path d="M40 31 h8 M40 35 h8" stroke="#6b21a8" stroke-width="1"/>`;
    case "WHALE":
      return `<ellipse cx="44" cy="34" rx="10" ry="6" fill="#93c5fd"/><path d="M52 34 l8-4 v8z" fill="#93c5fd"/>`;
    case "DISPATCH":
      return `<path d="M12 18 a16 16 0 0 1 32 0" fill="none" stroke="#e9d5ff" stroke-width="3"/><rect x="10" y="18" width="6" height="8" rx="2" fill="#e9d5ff"/><rect x="40" y="18" width="6" height="8" rx="2" fill="#e9d5ff"/>`;
    case "WAIT":
      return `<circle cx="44" cy="14" r="7" fill="none" stroke="#fecdd3" stroke-width="2"/><path d="M44 10 v5 l3 2" stroke="#fecdd3" stroke-width="1.6" fill="none"/>`;
    case "EXIT":
      return `<path d="M40 30 h12 M48 26 l6 4-6 4" stroke="#cffafe" stroke-width="2" fill="none"/>`;
    default:
      return "";
  }
}

export function agentSvg(kind: AgentId, ticker = "SOL"): string {
  const meta = AGENT_META[kind];
  const face = kind === "TOKEN" ? ticker.slice(0, 4) : "";
  return `
    <svg viewBox="0 0 56 56" class="blob-svg" aria-hidden="true">
      <defs>
        <radialGradient id="g-${kind}" cx="35%" cy="30%" r="70%">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="0.55"/>
          <stop offset="45%" stop-color="${meta.color}"/>
          <stop offset="100%" stop-color="${meta.color}" stop-opacity="0.75"/>
        </radialGradient>
      </defs>
      ${prop(kind)}
      <ellipse cx="28" cy="30" rx="18" ry="16" fill="url(#g-${kind})" />
      ${kind === "TOKEN" ? `<text x="28" y="34" text-anchor="middle" font-size="8" font-family="JetBrains Mono, monospace" fill="#041018">${face}</text>` : eyes(kind)}
    </svg>
  `;
}

interface AgentPose {
  x: number;
  y: number;
  tx: number;
  ty: number;
}

export class AgentStage {
  private poses = new Map<AgentId, AgentPose>();
  private nodes = new Map<AgentId, HTMLElement>();

  constructor(private root: HTMLElement) {
    for (const id of AGENT_ORDER) {
      const el = document.createElement("div");
      el.className = "agent";
      el.dataset.agent = id;
      el.innerHTML = `${agentSvg(id)}<span class="agent-name">${AGENT_META[id].name}</span>`;
      root.appendChild(el);
      this.nodes.set(id, el);
      this.poses.set(id, { x: 0, y: 0, tx: 0, ty: 0 });
    }
  }

  setTicker(symbol: string, color: string): void {
    const node = this.nodes.get("TOKEN");
    if (!node) return;
    node.innerHTML = `${agentSvg("TOKEN", symbol)}<span class="agent-name">${symbol}</span>`;
    node.style.setProperty("--agent", color);
  }

  frame(snap: DeskSnapshot, chart: DOMRect, desk: DOMRect, stage: DOMRect, now: number): void {
    const flying = new Map(snap.scene.flights.map((f) => [f.agent, f]));
    AGENT_ORDER.forEach((id, index) => {
      const node = this.nodes.get(id);
      const pose = this.poses.get(id);
      if (!node || !pose) return;
      const flight = flying.get(id);
      const slotW = desk.width / AGENT_ORDER.length;
      const deskX = desk.left - stage.left + slotW * index + slotW / 2;
      const deskY = desk.top - stage.top + desk.height * 0.42;
      if (flight?.mode === "fly") {
        pose.tx = chart.left - stage.left + flight.x * chart.width;
        pose.ty = chart.top - stage.top + flight.y * chart.height;
        node.classList.add("flying");
      } else {
        pose.tx = deskX;
        pose.ty = deskY + Math.sin(now / 420 + index) * 5;
        node.classList.remove("flying");
      }
      if (pose.x === 0 && pose.y === 0) {
        pose.x = pose.tx;
        pose.y = pose.ty;
      }
      pose.x += (pose.tx - pose.x) * 0.12;
      pose.y += (pose.ty - pose.y) * 0.12;
      node.style.transform = `translate(${pose.x}px, ${pose.y}px)`;
      node.style.setProperty("--agent", id === "TOKEN" && snap.active ? snap.active.color : AGENT_META[id].color);
    });
  }
}
