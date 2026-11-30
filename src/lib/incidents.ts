import crypto from "crypto";

import type { AivssResult } from "@/lib/aivss";
import type { BodDecision } from "@/lib/ssvc";
import { runTelemetryAnalysis } from "@/lib/telemetry-analysis";
import { classifyPolicyViolation } from "@/lib/telemetry-scoring";
import { listPolicyAudit } from "@/lib/governance-audit";

/**
 * Incidents queue (Phase 2.1). One row per incident: agent, type, severity,
 * AIVSS score (v1.0 model where assessed, else "not assessed"), SSVC/BOD
 * decision, first seen, status.
 *
 * State lives on globalThis, not in module scope — same pattern as
 * killswitch.ts / governance-store.ts: Next.js bundles each route/page
 * into its own server chunk, so a module-level `let` is a separate
 * instance per bundle. All bundles run in the same Node process, so
 * globalThis is the one store they all share. State is in-memory and
 * lost on restart.
 */

export type IncidentType =
  | "anomaly"
  | "policy-violation"
  | "loop"
  | "starvation"
  | "flooding"
  | "prompt-injection"
  | "baseline-drift"
  | "cross-agent-correlation";

export type IncidentSeverity = "Low" | "Medium" | "High" | "Critical";

export type IncidentStatus = "New" | "Acknowledged" | "Contained" | "Resolved";

export type IncidentNote = {
  timestamp: string;
  author?: string;
  text: string;
};

export type Incident = {
  id: string;
  agentId: string;
  agentName?: string;
  type: IncidentType;
  severity: IncidentSeverity;
  title: string;
  summary: string;
  /** v1.0 AIVSS result where a real five-metric vector + CVSS-BTE was assessed; null = not assessed. */
  aivss: AivssResult | null;
  /** SSVC/BOD timeline decision where one was computed; null when not assessed. */
  ssvcDecision: BodDecision | null;
  firstSeen: string;
  status: IncidentStatus;
  /** ISO timestamp set when the incident moves to Resolved; absent otherwise. Added Phase 4 for weekly "resolved in week" counts. */
  resolvedAt?: string;
  assignee?: string;
  evidence: {
    logs: string[];
    signals: string[];
    policyIds: string[];
  };
  suggestedRemediation?: string;
  notes: IncidentNote[];
};

export type IncidentInput = Omit<Incident, "id" | "firstSeen" | "status" | "notes" | "resolvedAt"> & {
  firstSeen?: string;
};

const GLOBAL_KEY = "__aagate_incidents_state";

type IncidentsGlobal = {
  [GLOBAL_KEY]?: Incident[];
  __aagate_incidents_seeded?: boolean;
};

function getStore(): Incident[] {
  const store = (globalThis as IncidentsGlobal)[GLOBAL_KEY];
  if (!store) {
    (globalThis as IncidentsGlobal)[GLOBAL_KEY] = [];
    return (globalThis as IncidentsGlobal)[GLOBAL_KEY] as Incident[];
  }
  return store;
}

function setStore(next: Incident[]): void {
  (globalThis as IncidentsGlobal)[GLOBAL_KEY] = next;
}

const SEVERITY_ORDER: Record<IncidentSeverity, number> = {
  Critical: 0,
  High: 1,
  Medium: 2,
  Low: 3,
};

export const INCIDENT_STATUS_FLOW: Record<IncidentStatus, IncidentStatus[]> = {
  New: ["Acknowledged"],
  Acknowledged: ["Contained", "Resolved"],
  Contained: ["Resolved"],
  Resolved: [],
};

export function canTransition(from: IncidentStatus, to: IncidentStatus): boolean {
  return INCIDENT_STATUS_FLOW[from].includes(to);
}

export async function createIncident(input: IncidentInput): Promise<Incident> {
  const incident: Incident = {
    ...input,
    id: `inc-${crypto.randomUUID()}`,
    firstSeen: input.firstSeen ?? new Date().toISOString(),
    status: "New",
    notes: [],
  };
  setStore([incident, ...getStore()]);
  return incident;
}

export async function getIncident(id: string): Promise<Incident | undefined> {
  return getStore().find((incident) => incident.id === id);
}

export async function listIncidents(): Promise<Incident[]> {
  await ensureSeeded();
  return getStore()
    .slice()
    .sort((a, b) => {
      const severityDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (severityDiff !== 0) return severityDiff;
      const scoreA = a.aivss?.aivss ?? -1;
      const scoreB = b.aivss?.aivss ?? -1;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return new Date(b.firstSeen).getTime() - new Date(a.firstSeen).getTime();
    });
}

export async function transitionIncident(
  id: string,
  to: IncidentStatus,
  note?: string,
  author?: string
): Promise<Incident> {
  const store = getStore();
  const index = store.findIndex((incident) => incident.id === id);
  if (index === -1) throw new Error(`Incident ${id} not found.`);
  const current = store[index];
  if (current.status !== to && !canTransition(current.status, to)) {
    throw new Error(
      `Cannot move incident from ${current.status} to ${to}. Allowed: ${INCIDENT_STATUS_FLOW[current.status].join(", ") || "none"}.`
    );
  }
  const updated: Incident = {
    ...current,
    status: to,
    // Phase 4: resolving stamps the time, so the weekly digest can count
    // incidents resolved inside the week. No other transition sets it.
    ...(to === "Resolved" ? { resolvedAt: new Date().toISOString() } : {}),
    notes:
      note !== undefined
        ? [...current.notes, { timestamp: new Date().toISOString(), author, text: note }]
        : current.notes,
  };
  const next = [...store];
  next[index] = updated;
  setStore(next);
  return updated;
}

export async function assignIncident(
  id: string,
  assignee: string
): Promise<Incident> {
  const store = getStore();
  const index = store.findIndex((incident) => incident.id === id);
  if (index === -1) throw new Error(`Incident ${id} not found.`);
  const trimmed = assignee.trim();
  if (!trimmed) throw new Error("Assignee name is required.");
  const updated: Incident = { ...store[index], assignee: trimmed };
  const next = [...store];
  next[index] = updated;
  setStore(next);
  return updated;
}

export async function addIncidentNote(
  id: string,
  text: string,
  author?: string
): Promise<Incident> {
  const store = getStore();
  const index = store.findIndex((incident) => incident.id === id);
  if (index === -1) throw new Error(`Incident ${id} not found.`);
  const trimmed = text.trim();
  if (!trimmed) throw new Error("Note text is required.");
  const updated: Incident = {
    ...store[index],
    notes: [
      ...store[index].notes,
      { timestamp: new Date().toISOString(), author, text: trimmed },
    ],
  };
  const next = [...store];
  next[index] = updated;
  setStore(next);
  return updated;
}

export async function resetIncidents(): Promise<void> {
  setStore([]);
  (globalThis as IncidentsGlobal).__aagate_incidents_seeded = false;
}

/** Severity from a 0-100 heuristic score (UEBA / anomaly). */
export function severityForScore(score: number): IncidentSeverity {
  if (score >= 80) return "Critical";
  if (score >= 65) return "High";
  if (score >= 50) return "Medium";
  return "Low";
}

/**
 * Seed incidents from existing sources (idempotent — only when the store
 * is empty): telemetry-analysis QSAF alerts + UEBA scores,
 * telemetry-scoring anomaly/violation classifications, and governance-audit
 * policy decisions. Seeded incidents have AIVSS "not assessed": no
 * five-metric vector + CVSS-BTE exists for them, and one is never invented
 * from event counts.
 */
export async function ensureSeeded(): Promise<void> {
  if ((globalThis as IncidentsGlobal).__aagate_incidents_seeded) return;
  (globalThis as IncidentsGlobal).__aagate_incidents_seeded = true;
  if (getStore().length > 0) return;

  const seeded: Incident[] = [];
  const now = new Date().toISOString();

  try {
    const analysis = await runTelemetryAnalysis();

    for (const alert of analysis.qsafAlerts) {
      const severity: IncidentSeverity =
        alert.type === "flooding" ? "High" : "Medium";
      seeded.push({
        id: `inc-qsaf-${alert.agentId}-${alert.type}`,
        agentId: alert.agentId,
        type: alert.type,
        severity,
        title: `QSAF ${alert.type} detected`,
        summary: alert.details,
        aivss: null,
        ssvcDecision: null,
        firstSeen: now,
        status: "New",
        evidence: { logs: [alert.details], signals: [alert.type], policyIds: [] },
        suggestedRemediation:
          alert.type === "loop"
            ? "Limit recursion depth and add loop detection guards."
            : alert.type === "flooding"
              ? "Apply backoff and tune rate limit thresholds."
              : "Check agent heartbeat and restart the agent if it is stuck.",
        notes: [],
      });
    }

    for (const score of analysis.uebaScores) {
      if (score.baselineScore < 50) continue;
      seeded.push({
        id: `inc-ueba-${score.agentId}`,
        agentId: score.agentId,
        type: "anomaly",
        severity: severityForScore(score.baselineScore),
        title: "Anomalous agent behaviour (UEBA)",
        summary: `UEBA baseline score ${score.baselineScore} from signals: ${score.signals.join(", ") || "none"}. AIVSS not assessed.`,
        aivss: null,
        ssvcDecision: null,
        firstSeen: now,
        status: "New",
        evidence: { logs: [], signals: score.signals, policyIds: [] },
        suggestedRemediation:
          "Review recent telemetry, tighten access controls, and rerun baseline checks.",
        notes: [],
      });
    }
  } catch {
    // Telemetry is optional for seeding; an empty store is still usable.
  }

  try {
    const audit = await listPolicyAudit();
    for (const entry of audit) {
      if (entry.decision !== "deny") continue;
      const agentId =
        typeof entry.subject?.id === "string" ? entry.subject.id : "unknown";
      const classification = classifyPolicyViolation(
        entry.action,
        entry.explanation
      );
      seeded.push({
        id: `inc-audit-${entry.id}`,
        agentId,
        type: "policy-violation",
        severity: "High",
        title: `Policy violation: ${classification.classification}`,
        summary: `${entry.action} denied. ${entry.explanation}`,
        aivss: null,
        ssvcDecision: null,
        firstSeen: entry.timestamp,
        status: "New",
        evidence: {
          logs: [entry.explanation],
          signals: [entry.action],
          policyIds: entry.matchedPolicies,
        },
        suggestedRemediation: classification.suggestedRemediations,
        notes: [],
      });
    }
  } catch {
    // Audit log is optional for seeding.
  }

  if (seeded.length > 0) setStore(seeded);
}
