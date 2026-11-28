import { NextResponse } from "next/server";

import { getLiveAgents } from "@/lib/telemetry-agent-store";
import { listIncidents } from "@/lib/incidents";
import { listPolicyAudit } from "@/lib/governance-audit";
import { listKillSwitches } from "@/lib/killswitch";
import type { Agent } from "@/lib/types";

/**
 * Export (Phase 2.4): CSV of agents with risk scores plus a one-page
 * summary (agents by status, incidents by severity, top 5 riskiest
 * agents, policy decisions in the last 7 days).
 *
 * The numbers come from the same sources as the dashboard for the same
 * date range: live agents (getLiveAgents, the same store the overview
 * renders in Live mode), the incidents queue, and the policy audit log.
 *
 * GET /api/reports?format=csv (default) — CSV download with the summary
 * appended as a second section.
 * GET /api/reports?format=summary — the one-page summary as JSON.
 * GET /api/reports?agentId=<id> — restrict to one agent (agent-page export).
 * GET /api/reports?days=N — policy-decision window in days (default 7).
 */

type Summary = {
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

function csvCell(value: string | number): string {
  const text = String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvRow(values: (string | number)[]): string {
  return values.map(csvCell).join(",");
}

export async function buildReportSummary(
  agents: Agent[],
  windowDays: number
): Promise<Summary> {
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

function toCsv(agents: Agent[], summary: Summary): string {
  const lines: string[] = [];
  lines.push(csvRow(["id", "name", "type", "status", "riskScore", "model", "version", "lastCheckIn"]));
  for (const agent of [...agents].sort((a, b) => b.riskScore - a.riskScore)) {
    lines.push(
      csvRow([agent.id, agent.name, agent.type, agent.status, agent.riskScore, agent.model, agent.version, agent.lastCheckIn])
    );
  }
  lines.push("");
  lines.push("SUMMARY");
  lines.push(csvRow(["generatedAt", summary.generatedAt]));
  lines.push(csvRow(["windowDays", summary.windowDays]));
  lines.push(csvRow(["totalAgents", summary.totalAgents]));
  lines.push(csvRow(["totalIncidents", summary.totalIncidents]));
  lines.push(csvRow(["quarantinedAgents", summary.quarantinedAgents]));
  lines.push(csvRow(["metric", "key", "count"]));
  for (const [status, count] of Object.entries(summary.agentsByStatus)) {
    lines.push(csvRow(["agentsByStatus", status, count]));
  }
  for (const [severity, count] of Object.entries(summary.incidentsBySeverity)) {
    lines.push(csvRow(["incidentsBySeverity", severity, count]));
  }
  for (const [status, count] of Object.entries(summary.incidentsByStatus)) {
    lines.push(csvRow(["incidentsByStatus", status, count]));
  }
  lines.push(csvRow(["policyDecisionsLastWindow", "total", summary.policyDecisionsLastWindow.total]));
  lines.push(csvRow(["policyDecisionsLastWindow", "allow", summary.policyDecisionsLastWindow.allow]));
  lines.push(csvRow(["policyDecisionsLastWindow", "deny", summary.policyDecisionsLastWindow.deny]));
  lines.push(csvRow(["rank", "agentId", "agentName", "riskScore", "status"]));
  summary.topRiskiestAgents.forEach((agent, i) => {
    lines.push(csvRow([`top${i + 1}`, agent.id, agent.name, agent.riskScore, agent.status]));
  });
  return lines.join("\n") + "\n";
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const format = url.searchParams.get("format") ?? "csv";
  const agentId = url.searchParams.get("agentId") ?? undefined;
  const daysRaw = Number(url.searchParams.get("days") ?? "7");
  const windowDays = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.floor(daysRaw) : 7;

  let agents = await getLiveAgents();
  if (agentId) {
    agents = agents.filter((agent) => agent.id === agentId);
    if (agents.length === 0) {
      return NextResponse.json({ error: `Agent ${agentId} not found.` }, { status: 404 });
    }
  }

  const summary = await buildReportSummary(agents, windowDays);

  if (format === "summary" || format === "json") {
    return NextResponse.json({ summary, agents });
  }

  if (format !== "csv") {
    return NextResponse.json(
      { error: "Invalid format: expected csv or summary." },
      { status: 400 }
    );
  }

  const csv = toCsv(agents, summary);
  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="aagate-report-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
}
