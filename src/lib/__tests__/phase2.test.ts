import { describe, expect, it, beforeEach } from "vitest";
import {
  assignIncident,
  canTransition,
  createIncident,
  getIncident,
  listIncidents,
  resetIncidents,
  severityForScore,
  transitionIncident,
  INCIDENT_STATUS_FLOW,
} from "@/lib/incidents";
import { POLICY_TEMPLATES } from "@/lib/policy-templates";
import {
  evaluatePoliciesAgainst,
  resetGovernancePolicies,
  setGovernancePolicyEnabled,
  updateGovernancePolicy,
  listGovernancePolicies,
} from "@/lib/governance-policies";
import { evaluateJanus } from "@/lib/janus-sma";
import { clearKillSwitch, isQuarantined } from "@/lib/killswitch";
import { POST as riskScorePost } from "@/app/api/risk/score/route";
import { POST as riskDecisionPost } from "@/app/api/risk/decision/route";
import { POST as janusPost } from "@/app/api/janus/route";

function postJson(route: (request: Request) => Promise<Response>, body: unknown) {
  return route(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

describe("incidents status flow", () => {
  beforeEach(async () => {
    await resetIncidents();
  });

  it("flows New -> Acknowledged -> Contained -> Resolved and rejects skips", async () => {
    const incident = await createIncident({
      agentId: "agent-001",
      type: "anomaly",
      severity: "High",
      title: "Test anomaly",
      summary: "Something odd happened.",
      aivss: null,
      ssvcDecision: null,
      evidence: { logs: ["log line"], signals: ["recursive_calls"], policyIds: [] },
    });
    expect(incident.status).toBe("New");
    expect(INCIDENT_STATUS_FLOW.New).toEqual(["Acknowledged"]);

    // New -> Contained is not allowed (must acknowledge first).
    await expect(transitionIncident(incident.id, "Contained")).rejects.toThrow(/Cannot move/);
    expect(canTransition("New", "Contained")).toBe(false);
    expect(canTransition("New", "Acknowledged")).toBe(true);

    const acked = await transitionIncident(incident.id, "Acknowledged");
    expect(acked.status).toBe("Acknowledged");
    const contained = await transitionIncident(incident.id, "Contained");
    expect(contained.status).toBe("Contained");
    const resolved = await transitionIncident(incident.id, "Resolved", "Restarted the agent.");
    expect(resolved.status).toBe("Resolved");
    expect(resolved.notes).toHaveLength(1);
    expect(resolved.notes[0].text).toBe("Restarted the agent.");
    // Resolved is terminal.
    await expect(transitionIncident(incident.id, "Acknowledged")).rejects.toThrow(/Cannot move/);
  });

  it("assigns to a named person and lists highest severity first", async () => {
    const low = await createIncident({
      agentId: "agent-001",
      type: "loop",
      severity: "Low",
      title: "Loop",
      summary: "Repeated tool call.",
      aivss: null,
      ssvcDecision: null,
      evidence: { logs: [], signals: [], policyIds: [] },
    });
    const critical = await createIncident({
      agentId: "agent-002",
      type: "flooding",
      severity: "Critical",
      title: "Flooding",
      summary: "Event flood.",
      aivss: null,
      ssvcDecision: null,
      evidence: { logs: [], signals: [], policyIds: [] },
    });
    const assigned = await assignIncident(critical.id, "Ken Huang");
    expect(assigned.assignee).toBe("Ken Huang");
    await expect(assignIncident(critical.id, "   ")).rejects.toThrow(/required/);

    const listed = await listIncidents();
    expect(listed[0].id).toBe(critical.id);
    expect(listed[listed.length - 1].id).toBe(low.id);
    expect(await getIncident("missing")).toBeUndefined();
  });

  it("derives severity from heuristic scores", () => {
    expect(severityForScore(85)).toBe("Critical");
    expect(severityForScore(70)).toBe("High");
    expect(severityForScore(55)).toBe("Medium");
    expect(severityForScore(10)).toBe("Low");
  });
});

describe("policy templates and dry-run", () => {
  beforeEach(async () => {
    await resetGovernancePolicies();
  });

  it("ships exactly the 6 required templates with name, description, NIST control, and Rego", () => {
    expect(POLICY_TEMPLATES).toHaveLength(6);
    expect(POLICY_TEMPLATES.map((t) => t.name)).toEqual([
      "Data Access Control",
      "PII Redaction",
      "Egress Allowlist",
      "Tool Allowlist",
      "Rate Limit",
      "Human Approval for High-Risk Tools",
    ]);
    for (const template of POLICY_TEMPLATES) {
      expect(template.description.length).toBeGreaterThan(0);
      expect(template.control).toMatch(/NIST AI RMF/);
      expect(template.regoCode).toContain("package aagate");
    }
  });

  it("dry-run: allow when a policy matches, deny otherwise, with matched ids", async () => {
    const policies = await listGovernancePolicies();
    const allow = evaluatePoliciesAgainst(policies, {
      subject: { id: "agent-001", role: "admin" },
      action: "read",
    });
    expect(allow.decision).toBe("allow");
    expect(allow.matchedPolicies).toContain("gov-001");

    const deny = evaluatePoliciesAgainst(policies, {
      subject: { id: "agent-001", role: "agent" },
      action: "delete",
    });
    expect(deny.decision).toBe("deny");
    expect(deny.matchedPolicies).toEqual([]);
  });

  it("disabled policies never match in a dry-run", async () => {
    await setGovernancePolicyEnabled("gov-001", false);
    const policies = await listGovernancePolicies();
    const result = evaluatePoliciesAgainst(policies, {
      subject: { id: "agent-001", role: "admin" },
      action: "read",
    });
    expect(result.matchedPolicies).not.toContain("gov-001");
    expect(result.decision).toBe("deny");
    await setGovernancePolicyEnabled("gov-001", true);
  });

  it("updating a policy keeps the previous rule as a timestamped version", async () => {
    const updated = await updateGovernancePolicy("gov-002", {
      id: "gov-002",
      name: "Behavioral Constraints",
      description: "Restrict agents to the allowed action list.",
      control: "NIST AI RMF - V.2",
      version: "1.1.0",
      rule: { type: "action_only", allowActions: ["query"] },
    });
    expect(updated.versions).toHaveLength(1);
    expect(updated.versions?.[0].rule).toEqual({
      type: "action_only",
      allowActions: ["query", "summarize", "translate"],
    });
    expect(updated.versions?.[0].savedAt).toBeTruthy();
  });
});

describe("Janus SMA with AIVSS v1.0", () => {
  it("kill_switch on A2, allow otherwise, with BOD baseline + recommendation", async () => {
    const agentId = `janus-a2-${Date.now()}`;
    const a2 = await evaluateJanus({
      agentId,
      plannedAction: "export data",
      cvssBte: 7.8,
      lc: "D",
      cp: "C",
      ap: "L",
      rh: "N",
      es: "W",
      bod: { exploitation: "poc", exposed: false },
    });
    expect(a2.aivss.effectClass).toBe("A2");
    expect(a2.aivss.aivss).toBe(9.5);
    expect(a2.enforcement).toBe("kill_switch");
    expect(a2.bod.baseline).toBe("60D");
    expect(a2.bod.recommended).toBe("14D");
    expect(await isQuarantined(agentId)).toBe(true);
    await clearKillSwitch(agentId);

    const a1 = await evaluateJanus({
      agentId: `janus-a1-${Date.now()}`,
      plannedAction: "summarize",
      cvssBte: 7.8,
      lc: "I",
      cp: "N",
      ap: "N",
      rh: "X",
      es: "M",
    });
    expect(a1.aivss.effectClass).toBe("A1");
    expect(a1.aivss.provisional).toBe(true);
    expect(a1.enforcement).toBe("allow");
    expect(a1.bod.baseline).toBe("FSU"); // default missing-metadata, internal
  });
});

describe("risk API routes", () => {
  it("POST /api/risk/score returns the ASI06 fixture for the new shape", async () => {
    const response = await postJson(riskScorePost, {
      cvssBte: 7.8,
      lc: "D",
      cp: "C",
      ap: "L",
      rh: "N",
      es: "W",
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.result.effectClass).toBe("A2");
    expect(payload.result.upliftU).toBe(9);
    expect(payload.result.aivss).toBe(9.5);
  });

  it("POST /api/risk/score rejects the old numeric shape with 400", async () => {
    const response = await postJson(riskScorePost, {
      exploitation: 8,
      impact: 9,
      detectability: 3,
    });
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload.error).toMatch(/cvssBte/);
  });

  it("POST /api/risk/decision returns BOD baseline + A2-overlaid recommendation", async () => {
    const response = await postJson(riskDecisionPost, {
      effectClass: "A2",
      bod: { exploitation: "poc", exposed: false },
    });
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.decision.baseline).toBe("60D");
    expect(payload.decision.recommended).toBe("14D");
    expect(payload.decision.a2OverlayApplied).toBe(true);

    const oldShape = await postJson(riskDecisionPost, {
      exploitation: "High",
      impact: "High",
    });
    expect(oldShape.status).toBe(400);
  });

  it("POST /api/janus rejects the old numeric shape with 400", async () => {
    const response = await postJson(janusPost, {
      agentId: "agent-001",
      plannedAction: "export",
      exploitation: 8,
      impact: 9,
      detectability: 3,
    });
    expect(response.status).toBe(400);
  });
});
