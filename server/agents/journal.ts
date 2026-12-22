import type { AgentTaskRecord, CoreAgentId, TradeRecord } from "../types.ts";

export interface JournalMetrics {
  totalClosedTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  profitFactor: number;
  realizedPnlUsd: number;
  totalFeesUsd: number;
  avgWinUsd: number;
  avgLossUsd: number;
  expectancyUsd: number;
  maxDrawdownPct: number;
  agentTasksRecorded: number;
  agentErrors: number;
}

/**
 * JOURNAL — Permanent Trading Memory & Audit Analytics (Spec Part 12).
 * Records agent task outputs and computes real performance metrics from actual trade history.
 * Never modifies live strategy parameters automatically.
 */
export class JournalAgent {
  private taskLog: AgentTaskRecord[] = [];
  private latestByAgent = new Map<CoreAgentId, AgentTaskRecord>();
  private errorCount = 0;

  recordTask(rec: AgentTaskRecord): void {
    this.latestByAgent.set(rec.agent, rec);
    this.taskLog.push(rec);
    if (this.taskLog.length > 200) this.taskLog = this.taskLog.slice(-150);
    if (rec.error) this.errorCount += 1;
  }

  latestAgents(): Record<string, AgentTaskRecord> {
    const out: Record<string, AgentTaskRecord> = {};
    for (const [k, v] of this.latestByAgent.entries()) out[k] = v;
    return out;
  }

  metrics(trades: TradeRecord[], totalFeesUsd: number, maxDrawdownPct: number): JournalMetrics {
    const exits = trades.filter((t) => t.side === "SELL" || t.side === "STOP" || t.side === "TRAIL" || t.side === "HALF");
    const wins = exits.filter((t) => t.pnlUsd > 0);
    const losses = exits.filter((t) => t.pnlUsd < 0);
    const grossWin = wins.reduce((s, t) => s + t.pnlUsd, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnlUsd, 0));
    const realizedPnlUsd = exits.reduce((s, t) => s + t.pnlUsd, 0);
    const total = exits.length;
    const winRate = total > 0 ? wins.length / total : 0;
    const avgWinUsd = wins.length > 0 ? grossWin / wins.length : 0;
    const avgLossUsd = losses.length > 0 ? grossLoss / losses.length : 0;
    const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
    const expectancyUsd = total > 0 ? realizedPnlUsd / total : 0;

    return {
      totalClosedTrades: total,
      wins: wins.length,
      losses: losses.length,
      winRatePct: Math.round(winRate * 1000) / 10,
      profitFactor: Math.round(profitFactor * 100) / 100,
      realizedPnlUsd: Math.round(realizedPnlUsd * 100) / 100,
      totalFeesUsd: Math.round(totalFeesUsd * 10000) / 10000,
      avgWinUsd: Math.round(avgWinUsd * 100) / 100,
      avgLossUsd: Math.round(avgLossUsd * 100) / 100,
      expectancyUsd: Math.round(expectancyUsd * 100) / 100,
      maxDrawdownPct: Math.round(maxDrawdownPct * 100) / 100,
      agentTasksRecorded: this.taskLog.length,
      agentErrors: this.errorCount,
    };
  }
}
