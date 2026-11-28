/**
 * Weekly digest (Phase 4.1). Pure builder: given the same stores the
 * Overview and Incidents pages read, produce one Monday-to-Sunday summary.
 *
 * Honesty notes, by design:
 * - Agents added counts ONLY `agent.registered` telemetry events in the
 *   window. Data-store agents carry no creation timestamp, so they cannot
 *   be placed in a week; the digest says so instead of guessing.
 * - Incidents are never given an AIVSS value here; the digest reports the
 *   counts listIncidents() would show for the same window.
 * - "Resolved in week" counts incidents whose resolvedAt (stamped by
 *   transitionIncident on moving to Resolved) falls in the window, plus a
 *   separate "currently Resolved" count for incidents resolved at any time.
 *
 * Week windows are UTC Mondays 00:00:00 through Sundays 23:59:59.999.
 */

import { listIncidents, type Incident } from "@/lib/incidents";
import { listPolicyAudit, type PolicyAuditEntry } from "@/lib/governance-audit";
import { listKillSwitches } from "@/lib/killswitch";
import { getGovernanceEvents } from "@/lib/governance-store";
import { getLiveAgents } from "@/lib/telemetry-agent-store";
import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";
import type { GovernanceEventSummary } from "@/lib/event-schemas";
import type { Agent } from "@/lib/types";

export type DigestAgentAdded = {
  id: string;
  name: string;
  registeredAt: string;
};

export type DigestIncidentOpened = {
  id: string;
  title: string;
  agentId: string;
  severity: Incident["severity"];
  firstSeen: string;
};

export type DigestPolicyChange = {
  kind: "audit-decision" | "governance-event";
  timestamp: string;
  summary: string;
};

export type DigestKillSwitchActivation = {
  agentId: string;
  reason: string;
  activatedAt: string;
};

export type WeeklyDigest = {
  weekStart: string;
  weekEnd: string;
  /** e.g. "Nov 23 – Nov 29, 2026". */
  weekLabel: string;
  agentsAdded: DigestAgentAdded[];
  /** Data-store agents have no creation timestamp; only telemetry registrations can be placed in a week. */
  agentsAddedNote: string;
  incidentsOpened: {
    total: number;
    bySeverity: Record<string, number>;
    items: DigestIncidentOpened[];
  };
  incidentsResolvedInWeek: { total: number; ids: string[] };
  incidentsCurrentlyResolved: number;
  incidentsCurrentlyOpen: number;
  highestRiskAgent: { id: string; name: string; riskScore: number; status: string } | null;
  policyChanges: { total: number; items: DigestPolicyChange[] };
  killSwitchActivations: DigestKillSwitchActivation[];
  dashboardLink: "/";
};

export type DigestInput = {
  agents: Agent[];
  incidents: Incident[];
  audit: PolicyAuditEntry[];
  killSwitches: { agentId: string; reason: string; activatedAt: string }[];
  governanceEvents: GovernanceEventSummary[];
  telemetryEvents: TelemetryEvent[];
  weekStart: Date;
  weekEnd: Date;
};

/** Monday 00:00:00.000 UTC of the week containing `date`. */
export function weekStartOf(date: Date): Date {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  // getUTCDay: 0 = Sunday … 6 = Saturday. Monday is 1.
  const daysSinceMonday = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - daysSinceMonday);
  return d;
}

/** Sunday 23:59:59.999 UTC of the week starting at `weekStart` (a Monday). */
export function weekEndOf(weekStart: Date): Date {
  const end = new Date(weekStart.getTime());
  end.setUTCDate(end.getUTCDate() + 6);
  end.setUTCHours(23, 59, 59, 999);
  return end;
}

/**
 * Parse a `?week=YYYY-MM-DD` value. Returns the Monday of that week, or
 * null when the value is not a valid calendar date.
 */
export function parseWeekParam(value: string | null | undefined): Date | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (
    date.getUTCFullYear() !== Number(match[1]) ||
    date.getUTCMonth() !== Number(match[2]) - 1 ||
    date.getUTCDate() !== Number(match[3])
  ) {
    return null;
  }
  return weekStartOf(date);
}

function formatDay(date: Date): string {
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export function weekLabelOf(weekStart: Date, weekEnd: Date): string {
  const year = weekEnd.getUTCFullYear();
  return `${formatDay(weekStart)} – ${formatDay(weekEnd)}, ${year}`;
}

function inWindow(timestamp: string, startMs: number, endMs: number): boolean {
  const ms = new Date(timestamp).getTime();
  return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
}

function registeredAgentFromEvent(event: TelemetryEvent): DigestAgentAdded | null {
  if (event.eventType !== "agent.registered") return null;
  const payload = event.payload as Record<string, unknown>;
  const agent = payload.agent as Record<string, unknown> | undefined;
  if (!agent || typeof agent.id !== "string" || typeof agent.name !== "string") return null;
  return { id: agent.id, name: agent.name, registeredAt: event.timestamp };
}

export function buildDigest(input: DigestInput): WeeklyDigest {
  const startMs = input.weekStart.getTime();
  const endMs = input.weekEnd.getTime();

  const agentsAdded: DigestAgentAdded[] = [];
  const seenAgentIds = new Set<string>();
  for (const event of input.telemetryEvents) {
    const added = registeredAgentFromEvent(event);
    if (!added || seenAgentIds.has(added.id)) continue;
    if (!inWindow(added.registeredAt, startMs, endMs)) continue;
    seenAgentIds.add(added.id);
    agentsAdded.push(added);
  }
  agentsAdded.sort((a, b) => a.registeredAt.localeCompare(b.registeredAt));

  const opened = input.incidents.filter((incident) =>
    inWindow(incident.firstSeen, startMs, endMs)
  );
  const bySeverity: Record<string, number> = {};
  for (const incident of opened) {
    bySeverity[incident.severity] = (bySeverity[incident.severity] ?? 0) + 1;
  }

  const resolvedInWeek = input.incidents.filter(
    (incident) => incident.resolvedAt && inWindow(incident.resolvedAt, startMs, endMs)
  );

  const highest = [...input.agents].sort((a, b) => b.riskScore - a.riskScore)[0];

  const policyChanges: DigestPolicyChange[] = [];
  for (const entry of input.audit) {
    if (!inWindow(entry.timestamp, startMs, endMs)) continue;
    policyChanges.push({
      kind: "audit-decision",
      timestamp: entry.timestamp,
      summary: `Policy ${entry.decision}: ${entry.action} (${entry.matchedPolicies.join(", ") || "no policy matched"})`,
    });
  }
  for (const event of input.governanceEvents) {
    if (!event.eventType.includes("policy")) continue;
    if (!inWindow(event.timestamp, startMs, endMs)) continue;
    policyChanges.push({
      kind: "governance-event",
      timestamp: event.timestamp,
      summary: `${event.eventType}: ${event.summary}`,
    });
  }
  policyChanges.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const killSwitchActivations = input.killSwitches
    .filter((entry) => inWindow(entry.activatedAt, startMs, endMs))
    .map((entry) => ({
      agentId: entry.agentId,
      reason: entry.reason,
      activatedAt: entry.activatedAt,
    }));

  return {
    weekStart: input.weekStart.toISOString(),
    weekEnd: input.weekEnd.toISOString(),
    weekLabel: weekLabelOf(input.weekStart, input.weekEnd),
    agentsAdded,
    agentsAddedNote:
      "Agents added counts telemetry registrations only. Agents in the data store carry no creation timestamp, so they cannot be placed in a week.",
    incidentsOpened: {
      total: opened.length,
      bySeverity,
      items: opened.map((incident) => ({
        id: incident.id,
        title: incident.title,
        agentId: incident.agentId,
        severity: incident.severity,
        firstSeen: incident.firstSeen,
      })),
    },
    incidentsResolvedInWeek: {
      total: resolvedInWeek.length,
      ids: resolvedInWeek.map((incident) => incident.id),
    },
    incidentsCurrentlyResolved: input.incidents.filter((i) => i.status === "Resolved").length,
    incidentsCurrentlyOpen: input.incidents.filter((i) => i.status !== "Resolved").length,
    highestRiskAgent: highest
      ? { id: highest.id, name: highest.name, riskScore: highest.riskScore, status: highest.status }
      : null,
    policyChanges: { total: policyChanges.length, items: policyChanges },
    killSwitchActivations,
    dashboardLink: "/",
  };
}

/** Gather the live stores and build the digest for the week of `week` (default: current week). */
export async function buildDigestForWeek(weekParam?: string | null): Promise<WeeklyDigest> {
  const monday = parseWeekParam(weekParam) ?? weekStartOf(new Date());
  const weekStart = monday;
  const weekEnd = weekEndOf(monday);
  const [agents, incidents, audit, killSwitches, governanceEvents, telemetryEvents] =
    await Promise.all([
      getLiveAgents(),
      listIncidents(),
      listPolicyAudit(),
      listKillSwitches(),
      getGovernanceEvents(),
      listTelemetry(),
    ]);
  return buildDigest({
    agents,
    incidents,
    audit,
    killSwitches,
    governanceEvents,
    telemetryEvents,
    weekStart,
    weekEnd,
  });
}

export function buildDigestText(digest: WeeklyDigest): string {
  const lines: string[] = [];
  lines.push(`AAGATE weekly digest — week of ${digest.weekLabel}`);
  lines.push(`Week: ${digest.weekStart.slice(0, 10)} to ${digest.weekEnd.slice(0, 10)}`);
  lines.push("");
  lines.push(`Agents added: ${digest.agentsAdded.length}`);
  for (const agent of digest.agentsAdded) {
    lines.push(`  - ${agent.name} (${agent.id}), registered ${agent.registeredAt.slice(0, 10)}`);
  }
  lines.push(`  Note: ${digest.agentsAddedNote}`);
  lines.push("");
  lines.push(`Incidents opened: ${digest.incidentsOpened.total}`);
  for (const [severity, count] of Object.entries(digest.incidentsOpened.bySeverity)) {
    lines.push(`  - ${severity}: ${count}`);
  }
  for (const item of digest.incidentsOpened.items) {
    lines.push(`  - [${item.severity}] ${item.title} (${item.id})`);
  }
  lines.push(`Incidents resolved in week: ${digest.incidentsResolvedInWeek.total}`);
  lines.push(`Incidents currently resolved: ${digest.incidentsCurrentlyResolved}`);
  lines.push(`Incidents currently open: ${digest.incidentsCurrentlyOpen}`);
  lines.push("");
  lines.push(
    digest.highestRiskAgent
      ? `Highest-risk agent: ${digest.highestRiskAgent.name} (${digest.highestRiskAgent.id}) — risk score ${digest.highestRiskAgent.riskScore}, ${digest.highestRiskAgent.status}`
      : "Highest-risk agent: none"
  );
  lines.push("");
  lines.push(`Policy changes: ${digest.policyChanges.total}`);
  for (const change of digest.policyChanges.items) {
    lines.push(`  - ${change.timestamp.slice(0, 10)} ${change.summary}`);
  }
  lines.push("");
  lines.push(`Kill-switch activations: ${digest.killSwitchActivations.length}`);
  for (const activation of digest.killSwitchActivations) {
    lines.push(`  - ${activation.agentId}: ${activation.reason} (${activation.activatedAt.slice(0, 10)})`);
  }
  lines.push("");
  lines.push(`Dashboard: ${digest.dashboardLink}`);
  return lines.join("\n") + "\n";
}
