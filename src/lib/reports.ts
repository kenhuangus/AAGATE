/**
 * Report summary for GET /api/reports (Phase 2.4).
 *
 * Lives in lib, not in the route file: Next.js route files may only export
 * route handlers, and an extra export breaks `tsc --noEmit` against the
 * generated .next/types once the app has been built.
 */

import { listIncidents } from "@/lib/incidents";
import { listPolicyAudit } from "@/lib/governance-audit";
import { listKillSwitches } from "@/lib/killswitch";
import type { Agent } from "@/lib/types";

export type ReportSummary = {
  generatedAt: string;
  windowDays: number;
  agentsByStatus: Record<string, number>;
  incidentsBySeverity: Record<string, number>;
  incidentsByStatus: Record<string, number>;
  topRiskiestAgents: { id: string; name: string; riskScore: number; status: string }[];
  policyDecisionsLastWindow: { total: number; allow: number; deny: number };
  quarantinedAgents: number;
  totalAgents: number;
  totalIncidents: number;
};

export async function buildReportSummary(
  agents: Agent[],
  windowDays: number
): Promise<ReportSummary> {
  const [incidents, audit, killSwitches] = await Promise.all([
    listIncidents(),
    listPolicyAudit(),
    listKillSwitches(),
  ]);
  const windowStart = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const recentAudit = audit.filter(
    (entry) => new Date(entry.timestamp).getTime() >= windowStart
  );

  const agentsByStatus: Record<string, number> = {};
  for (const agent of agents) {
    agentsByStatus[agent.status] = (agentsByStatus[agent.status] ?? 0) + 1;
  }
  const incidentsBySeverity: Record<string, number> = {};
  const incidentsByStatus: Record<string, number> = {};
  for (const incident of incidents) {
    incidentsBySeverity[incident.severity] =
      (incidentsBySeverity[incident.severity] ?? 0) + 1;
    incidentsByStatus[incident.status] =
      (incidentsByStatus[incident.status] ?? 0) + 1;
  }

  return {
    generatedAt: new Date().toISOString(),
    windowDays,
    agentsByStatus,
    incidentsBySeverity,
    incidentsByStatus,
    topRiskiestAgents: [...agents]
      .sort((a, b) => b.riskScore - a.riskScore)
      .slice(0, 5)
      .map((agent) => ({
        id: agent.id,
        name: agent.name,
        riskScore: agent.riskScore,
        status: agent.status,
      })),
    policyDecisionsLastWindow: {
      total: recentAudit.length,
      allow: recentAudit.filter((e) => e.decision === "allow").length,
      deny: recentAudit.filter((e) => e.decision === "deny").length,
    },
    quarantinedAgents: killSwitches.length,
    totalAgents: agents.length,
    totalIncidents: incidents.length,
  };
}
