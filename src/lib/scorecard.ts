/**
 * Scorecard (Phase 4.2). One page for the auditor/manager: AIVSS
 * distribution, MAESTRO coverage, policy decisions, containment actions.
 *
 * Honesty rules:
 * - The AIVSS distribution is over INCIDENTS with aivss != null. Agents
 *   have no AIVSS vector and one is never invented for them; incidents
 *   with aivss === null are counted separately as "not assessed".
 * - The AIVSS band is computed from the AIVSS value itself (CVSS-style
 *   bands: 0 None, 0.1–3.9 Low, 4.0–6.9 Medium, 7.0–8.9 High, 9.0–10.0
 *   Critical), not from the CVSS-BTE band.
 * - MAESTRO coverage comes from an explicit name/control mapping table
 *   applied to ENABLED policies. Policies that match nothing land in the
 *   "Unmapped" bucket, shown on the page, never hidden.
 * - Agents by status and top 5 riskiest agents reuse buildReportSummary
 *   (same counting as the reports export) instead of duplicating it.
 */

import { listIncidents, type Incident } from "@/lib/incidents";
import { listPolicyAudit, type PolicyAuditEntry } from "@/lib/governance-audit";
import { listGovernancePolicies } from "@/lib/governance-policies";
import type { GovernancePolicy } from "@/lib/governance-policy-types";
import { listKillSwitches } from "@/lib/killswitch";
import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";
import { buildReportSummary } from "@/lib/reports";
import { getLiveAgents } from "@/lib/telemetry-agent-store";
import type { Agent } from "@/lib/types";
import { explainAivssResult, type EffectClass } from "@/lib/aivss";

export type AivssBand = "None" | "Low" | "Medium" | "High" | "Critical";

export const MAESTRO_LAYERS = ["Model", "Agent", "Orchestration", "Data", "Infrastructure"] as const;
export type MaestroLayer = (typeof MAESTRO_LAYERS)[number];

/** CVSS-style band for an AIVSS value. */
export function aivssBandOf(aivssValue: number): AivssBand {
  if (aivssValue <= 0) return "None";
  if (aivssValue < 4.0) return "Low";
  if (aivssValue < 7.0) return "Medium";
  if (aivssValue < 9.0) return "High";
  return "Critical";
}

type PolicyLayerMapping = {
  /** Substring matched against the policy name (case-insensitive). */
  nameIncludes?: string;
  /** Exact NIST AI RMF control code, e.g. "NIST AI RMF - MAP-2". */
  control?: string;
  layers: MaestroLayer[];
};

/**
 * Explicit mapping from policy template names / NIST controls to MAESTRO
 * layers (docs/maestro-crosswalk.md). First matching rule wins per policy;
 * a policy whose name and control match nothing is Unmapped.
 */
export const POLICY_LAYER_MAP: PolicyLayerMapping[] = [
  { nameIncludes: "PII Redaction", control: "NIST AI RMF - MAP-2", layers: ["Data"] },
  { nameIncludes: "Tool Allowlist", layers: ["Agent"] },
  { nameIncludes: "Egress Allowlist", layers: ["Infrastructure", "Data"] },
  { nameIncludes: "Rate Limit", control: "NIST AI RMF - MEASURE-2", layers: ["Orchestration"] },
  { nameIncludes: "Human Approval", control: "NIST AI RMF - GOVERN-3", layers: ["Agent"] },
  { nameIncludes: "Data Access Control", control: "NIST AI RMF - GOVERN-1", layers: ["Data", "Agent"] },
  { nameIncludes: "Behavioral Constraints", layers: ["Agent"] },
  { nameIncludes: "Prompt", layers: ["Model"] },
  { nameIncludes: "Kill Switch", layers: ["Orchestration"] },
  { nameIncludes: "Egress", layers: ["Infrastructure"] },
];

/** Layers a policy maps to, or [] when it matches nothing (Unmapped). */
export function mapPolicyToLayers(policy: { name: string; control: string }): MaestroLayer[] {
  const name = policy.name.toLowerCase();
  for (const rule of POLICY_LAYER_MAP) {
    if (rule.nameIncludes && name.includes(rule.nameIncludes.toLowerCase())) {
      return rule.layers;
    }
    if (rule.control && policy.control === rule.control) {
      return rule.layers;
    }
  }
  return [];
}

export type MaestroCoverage = {
  layer: MaestroLayer;
  covered: boolean;
  policies: string[];
};

export type Scorecard = {
  generatedAt: string;
  windowDays: 30;
  /** Basis label shown on the page: distribution is over assessed incidents. */
  aivssBasis: string;
  aivssDistribution: {
    assessedTotal: number;
    notAssessed: number;
    byEffectClass: Record<EffectClass, number>;
    byBand: Record<AivssBand, number>;
  };
  /** Assessed incidents, one row each, for the "why this score" table. */
  assessedIncidents: Array<{
    id: string;
    title: string;
    effectClass: EffectClass;
    aivss: number;
    cvssBte: number;
    vector: string;
  }>;
  maestroCoverage: MaestroCoverage[];
  /** Enabled policies that matched no MAESTRO layer. Shown, not hidden. */
  unmappedPolicies: string[];
  policyDecisionsLast30Days: { total: number; allow: number; deny: number };
  containment: {
    killSwitchesActive: number;
    containmentExecutedLast30Days: number;
  };
  agentsByStatus: Record<string, number>;
  totalAgents: number;
  totalIncidents: number;
  topRiskiestAgents: { id: string; name: string; riskScore: number; status: string }[];
};

export type ScorecardInput = {
  agents: Agent[];
  incidents: Incident[];
  policies: GovernancePolicy[];
  audit: PolicyAuditEntry[];
  killSwitches: { agentId: string }[];
  telemetryEvents: TelemetryEvent[];
  now?: Date;
};

export async function buildScorecard(input: ScorecardInput): Promise<Scorecard> {
  const now = input.now ?? new Date();
  const windowStartMs = now.getTime() - 30 * 24 * 60 * 60 * 1000;

  const byEffectClass: Record<EffectClass, number> = { A0: 0, A1: 0, A2: 0, AX: 0 };
  const byBand: Record<AivssBand, number> = {
    None: 0,
    Low: 0,
    Medium: 0,
    High: 0,
    Critical: 0,
  };
  let assessedTotal = 0;
  let notAssessed = 0;
  const assessedIncidents: Scorecard["assessedIncidents"] = [];
  for (const incident of input.incidents) {
    if (!incident.aivss) {
      notAssessed += 1;
      continue;
    }
    assessedTotal += 1;
    byEffectClass[incident.aivss.effectClass] += 1;
    byBand[aivssBandOf(incident.aivss.aivss)] += 1;
    assessedIncidents.push({
      id: incident.id,
      title: incident.title,
      effectClass: incident.aivss.effectClass,
      aivss: incident.aivss.aivss,
      cvssBte: incident.aivss.cvssBte,
      vector: incident.aivss.vector,
    });
  }

  const enabledPolicies = input.policies.filter((policy) => policy.enabled !== false);
  const layerPolicies: Record<MaestroLayer, string[]> = {
    Model: [],
    Agent: [],
    Orchestration: [],
    Data: [],
    Infrastructure: [],
  };
  const unmappedPolicies: string[] = [];
  for (const policy of enabledPolicies) {
    const layers = mapPolicyToLayers(policy);
    if (layers.length === 0) {
      unmappedPolicies.push(policy.name);
      continue;
    }
    for (const layer of layers) {
      if (!layerPolicies[layer].includes(policy.name)) {
        layerPolicies[layer].push(policy.name);
      }
    }
  }
  const maestroCoverage: MaestroCoverage[] = MAESTRO_LAYERS.map((layer) => ({
    layer,
    covered: layerPolicies[layer].length > 0,
    policies: layerPolicies[layer],
  }));

  const recentAudit = input.audit.filter(
    (entry) => new Date(entry.timestamp).getTime() >= windowStartMs
  );

  const containmentExecutedLast30Days = input.telemetryEvents.filter(
    (event) =>
      event.eventType === "containment.executed" &&
      new Date(event.timestamp).getTime() >= windowStartMs
  ).length;

  // Reuse the reports summary for agents-by-status and top 5 riskiest
  // agents — same numbers as /api/reports. Policy decisions and totals
  // come from this builder's inputs (not the summary's live-store reads),
  // so the scorecard is a pure function of its inputs and unit-testable.
  const summary = await buildReportSummary(input.agents, 30);

  return {
    generatedAt: now.toISOString(),
    windowDays: 30,
    aivssBasis:
      "Distribution over incidents with an assessed AIVSS vector (aivss != null). Agents have no AIVSS vector; incidents without one are counted separately as not assessed.",
    aivssDistribution: { assessedTotal, notAssessed, byEffectClass, byBand },
    assessedIncidents,
    maestroCoverage,
    unmappedPolicies,
    policyDecisionsLast30Days: {
      total: recentAudit.length,
      allow: recentAudit.filter((e) => e.decision === "allow").length,
      deny: recentAudit.filter((e) => e.decision === "deny").length,
    },
    containment: {
      killSwitchesActive: input.killSwitches.length,
      containmentExecutedLast30Days,
    },
    agentsByStatus: summary.agentsByStatus,
    totalAgents: input.agents.length,
    totalIncidents: input.incidents.length,
    topRiskiestAgents: summary.topRiskiestAgents,
  };
}

/** Gather the live stores and build the scorecard for right now. */
export async function buildScorecardForNow(now?: Date): Promise<Scorecard> {
  const [agents, incidents, policies, audit, killSwitches, telemetryEvents] =
    await Promise.all([
      getLiveAgents(),
      listIncidents(),
      listGovernancePolicies(),
      listPolicyAudit(),
      listKillSwitches(),
      listTelemetry(),
    ]);
  return buildScorecard({ agents, incidents, policies, audit, killSwitches, telemetryEvents, now });
}

function csvCell(value: string | number): string {
  const text = String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function csvRow(values: (string | number)[]): string {
  return values.map(csvCell).join(",");
}

/** CSV export of the scorecard, one section per scorecard area. */
export function scorecardToCsv(scorecard: Scorecard): string {
  const lines: string[] = [];
  lines.push(csvRow(["section", "metric", "key", "value"]));
  lines.push(csvRow(["meta", "generatedAt", "", scorecard.generatedAt]));
  lines.push(csvRow(["meta", "windowDays", "", scorecard.windowDays]));
  lines.push(csvRow(["meta", "totalAgents", "", scorecard.totalAgents]));
  lines.push(csvRow(["meta", "totalIncidents", "", scorecard.totalIncidents]));
  lines.push(csvRow(["aivss", "assessedTotal", "", scorecard.aivssDistribution.assessedTotal]));
  lines.push(csvRow(["aivss", "notAssessed", "", scorecard.aivssDistribution.notAssessed]));
  for (const [effectClass, count] of Object.entries(scorecard.aivssDistribution.byEffectClass)) {
    lines.push(csvRow(["aivss", "byEffectClass", effectClass, count]));
  }
  for (const [band, count] of Object.entries(scorecard.aivssDistribution.byBand)) {
    lines.push(csvRow(["aivss", "byBand", band, count]));
  }
  for (const row of scorecard.assessedIncidents) {
    lines.push(
      csvRow([
        "aivss",
        "incident",
        `${row.title} (${row.id})`,
        explainAivssResult(row).sentence,
      ])
    );
  }
  for (const coverage of scorecard.maestroCoverage) {
    lines.push(
      csvRow([
        "maestro",
        "coverage",
        coverage.layer,
        coverage.covered ? `covered: ${coverage.policies.join("; ")}` : "not covered",
      ])
    );
  }
  for (const name of scorecard.unmappedPolicies) {
    lines.push(csvRow(["maestro", "unmappedPolicy", name, ""]));
  }
  lines.push(csvRow(["policy", "decisionsLast30Days", "total", scorecard.policyDecisionsLast30Days.total]));
  lines.push(csvRow(["policy", "decisionsLast30Days", "allow", scorecard.policyDecisionsLast30Days.allow]));
  lines.push(csvRow(["policy", "decisionsLast30Days", "deny", scorecard.policyDecisionsLast30Days.deny]));
  lines.push(csvRow(["containment", "killSwitchesActive", "", scorecard.containment.killSwitchesActive]));
  lines.push(
    csvRow(["containment", "containmentExecutedLast30Days", "", scorecard.containment.containmentExecutedLast30Days])
  );
  for (const [status, count] of Object.entries(scorecard.agentsByStatus)) {
    lines.push(csvRow(["agents", "byStatus", status, count]));
  }
  scorecard.topRiskiestAgents.forEach((agent, i) => {
    lines.push(csvRow(["agents", `top${i + 1}`, `${agent.name} (${agent.id})`, agent.riskScore]));
  });
  return lines.join("\n") + "\n";
}
