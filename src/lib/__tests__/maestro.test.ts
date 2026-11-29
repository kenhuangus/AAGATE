import { describe, expect, it } from "vitest";

import {
  AIVSS_METRIC_LAYER_MAP,
  buildMaestroThreatModel,
  DRIFT_KIND_MAP,
  MAESTRO_CROSS_LAYER_THREATS,
  MAESTRO_LAYERS,
  mapPolicyToLayers,
  PROMPT_INJECTION_RULE_MAP,
  threatById,
  type BuildMaestroInput,
} from "@/lib/maestro";
import type { PromptInjectionFlag, PromptInjectionRuleId } from "@/lib/prompt-injection";
import type { BaselineDriftFlag, DriftKind } from "@/lib/baselines";
import type { Incident, IncidentType } from "@/lib/incidents";
import { scoreAivss } from "@/lib/aivss";
import { buildScorecard } from "@/lib/scorecard";
import type { GovernancePolicy } from "@/lib/governance-policy-types";

function injectionFlag(overrides: Partial<PromptInjectionFlag> = {}): PromptInjectionFlag {
  return {
    id: "pi-test-1",
    ruleId: "instruction-override",
    ruleName: "Instruction override",
    severity: "high",
    excerpt: "ignore previous instructions",
    field: "result",
    agentId: "agent-1",
    tool: "web_search",
    eventType: "tool.decision",
    timestamp: "2026-11-28T10:00:00.000Z",
    dismissed: false,
    ...overrides,
  };
}

function driftFlag(overrides: Partial<BaselineDriftFlag> = {}): BaselineDriftFlag {
  return {
    id: "bd-test-1",
    agentId: "agent-1",
    kind: "new-tool",
    kindLabel: "New tool",
    severity: "high",
    tool: "shell_exec",
    detail: "Tool shell_exec was not used in the baseline window.",
    signature: "agent-1\nnew-tool\nshell_exec\nshell_exec",
    timestamp: "2026-11-28T13:00:00.000Z",
    acknowledged: false,
    ...overrides,
  };
}

function incident(overrides: Partial<Incident> = {}): Incident {
  return {
    id: "inc-test-1",
    agentId: "agent-1",
    type: "anomaly",
    severity: "Medium",
    title: "Test incident",
    summary: "Something odd happened.",
    aivss: null,
    ssvcDecision: null,
    firstSeen: "2026-11-28T10:00:00.000Z",
    status: "New",
    evidence: { logs: [], signals: [], policyIds: [] },
    notes: [],
    ...overrides,
  };
}

function model(input: Partial<BuildMaestroInput> = {}) {
  return buildMaestroThreatModel({
    injectionFlags: [],
    driftFlags: [],
    incidents: [],
    policies: [],
    now: new Date("2026-11-28T12:00:00Z"),
    ...input,
  });
}

describe("the seven layers", () => {
  it("has exactly the 7 canonical layers, in order, with the framework's names", () => {
    expect(MAESTRO_LAYERS.map((l) => l.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(MAESTRO_LAYERS.map((l) => l.name)).toEqual([
      "Foundation Models",
      "Data Operations",
      "Agent Frameworks",
      "Deployment & Infrastructure",
      "Evaluation & Observability",
      "Security & Compliance",
      "Agent Ecosystem",
    ]);
  });

  it("names no version anywhere — there is no MAESTRO v2", () => {
    for (const layer of MAESTRO_LAYERS) {
      expect(layer.name).not.toMatch(/v2|version/i);
      for (const threat of layer.threats) {
        expect(threat.name).not.toMatch(/v2|version/i);
      }
    }
  });

  it("has 50 framework threats, every id unique and resolvable", () => {
    const all = MAESTRO_LAYERS.flatMap((l) => l.threats);
    expect(all).toHaveLength(50);
    expect(new Set(all.map((t) => t.id)).size).toBe(50);
    for (const threat of all) {
      expect(threatById(threat.id)).toBe(threat);
    }
  });

  it("lists the 5 cross-layer threats without assigning them to a layer", () => {
    expect(MAESTRO_CROSS_LAYER_THREATS.map((t) => t.name)).toEqual([
      "Supply Chain Attacks",
      "Lateral Movement",
      "Privilege Escalation",
      "Data Leakage",
      "Goal Misalignment Cascades",
    ]);
  });
});

describe("signal mappings", () => {
  it("every mapping names a real framework threat on the mapped layer", () => {
    const allMappings = [
      ...Object.values(PROMPT_INJECTION_RULE_MAP).flat(),
      ...Object.values(DRIFT_KIND_MAP).flat(),
    ];
    expect(allMappings.length).toBeGreaterThan(0);
    for (const mapping of allMappings) {
      const threat = threatById(mapping.threatId);
      expect(threat).toBeDefined();
      expect(threat?.layer).toBe(mapping.layer);
      expect(mapping.rationale.length).toBeGreaterThan(0);
    }
  });

  it("every prompt-injection rule maps to at least one layer", () => {
    const rules: PromptInjectionRuleId[] = [
      "instruction-override",
      "injected-instruction",
      "role-confusion",
      "suspicious-phrasing",
    ];
    for (const rule of rules) {
      expect(PROMPT_INJECTION_RULE_MAP[rule].length).toBeGreaterThanOrEqual(1);
    }
    expect(PROMPT_INJECTION_RULE_MAP["instruction-override"].map((m) => m.layer)).toEqual([1, 3]);
    expect(PROMPT_INJECTION_RULE_MAP["injected-instruction"][0]).toMatchObject({
      layer: 2,
      threatId: "L2-compromised-rag-pipelines",
      confidence: "direct",
    });
  });

  it("marks the weak injection inferences uncertain instead of asserting them", () => {
    expect(
      PROMPT_INJECTION_RULE_MAP["suspicious-phrasing"].every((m) => m.uncertain)
    ).toBe(true);
    expect(
      PROMPT_INJECTION_RULE_MAP["role-confusion"].find((m) => m.layer === 7)?.uncertain
    ).toBe(true);
    expect(
      PROMPT_INJECTION_RULE_MAP["instruction-override"].every((m) => !m.uncertain)
    ).toBe(true);
  });

  it("every drift kind maps to at least one layer; the weak ones are uncertain", () => {
    const kinds: DriftKind[] = ["new-tool", "frequency-spike", "new-target", "out-of-hours"];
    for (const kind of kinds) {
      expect(DRIFT_KIND_MAP[kind].length).toBeGreaterThanOrEqual(1);
    }
    expect(DRIFT_KIND_MAP["frequency-spike"]).toEqual([
      expect.objectContaining({ layer: 4, threatId: "L4-denial-of-service-attacks", uncertain: false }),
    ]);
    expect(DRIFT_KIND_MAP["new-target"].every((m) => m.uncertain)).toBe(true);
    expect(DRIFT_KIND_MAP["out-of-hours"].every((m) => m.uncertain)).toBe(true);
  });

  it("maps each AIVSS metric to layers without naming a threat", () => {
    expect(AIVSS_METRIC_LAYER_MAP.lc.map((m) => m.layer)).toEqual([1, 3]);
    expect(AIVSS_METRIC_LAYER_MAP.cp.map((m) => m.layer)).toEqual([2]);
    expect(AIVSS_METRIC_LAYER_MAP.ap.map((m) => m.layer)).toEqual([7]);
    expect(AIVSS_METRIC_LAYER_MAP.rh.map((m) => m.layer)).toEqual([3]);
  });
});

describe("policy mapping (shared with the scorecard)", () => {
  it("maps the template policies to the 7 layers; unknown policies stay unmapped", () => {
    expect(mapPolicyToLayers({ name: "PII Redaction", control: "NIST AI RMF - MAP-2" })).toEqual([
      "Data Operations",
      "Security & Compliance",
    ]);
    expect(mapPolicyToLayers({ name: "Tool Allowlist", control: "" })).toEqual(["Agent Frameworks"]);
    expect(mapPolicyToLayers({ name: "Kill Switch", control: "" })).toEqual(["Security & Compliance"]);
    expect(mapPolicyToLayers({ name: "Something Custom", control: "NIST AI RMF - CUSTOM-9" })).toEqual([]);
  });
});

describe("buildMaestroThreatModel", () => {
  it("starts empty: 7 layers, none observed or covered, all gaps", () => {
    const result = model();
    expect(result.layers).toHaveLength(7);
    expect(result.counts).toEqual({
      observedLayers: 0,
      coveredLayers: 0,
      gapLayers: 7,
      observedThreats: 0,
      totalThreats: 50,
      evidenceCount: 0,
      unmappedCount: 0,
    });
    expect(result.unmappedSignals).toEqual([]);
  });

  it("lights up Layers 1 and 3 from an instruction-override flag, with evidence links", () => {
    const flag = injectionFlag();
    const result = model({ injectionFlags: [flag] });
    const l1 = result.layers[0];
    const l3 = result.layers[2];
    expect(l1.observed).toBe(true);
    expect(l1.observedThreats.map((o) => o.threat.id)).toEqual(["L1-adversarial-examples"]);
    expect(l1.observedThreats[0].evidence).toEqual([
      expect.objectContaining({ id: flag.id, href: "/prompt-injection", kind: "prompt-injection" }),
    ]);
    expect(l3.observedThreats.map((o) => o.threat.id)).toEqual(["L3-input-validation-attacks"]);
    expect(result.counts.observedLayers).toBe(2);
    // Every other layer is unobserved and lists the threat as having no evidence.
    expect(result.layers[1].observedThreats).toEqual([]);
    expect(result.layers[1].unobservedThreats.map((t) => t.id)).toContain("L2-compromised-rag-pipelines");
  });

  it("lights up Layer 7 (and Layer 3, uncertain) from a new-tool drift flag", () => {
    const flag = driftFlag();
    const result = model({ driftFlags: [flag] });
    const l7 = result.layers[6];
    expect(l7.observedThreats.map((o) => o.threat.id)).toEqual(["L7-agent-tool-misuse"]);
    expect(l7.observedThreats[0].evidence[0]).toMatchObject({ href: "/baselines", kind: "baseline-drift" });
    const l3 = result.layers[2];
    expect(l3.observedThreats.map((o) => o.threat.id)).toEqual(["L3-framework-evasion"]);
    expect(l3.observedThreats[0].uncertain).toBe(true);
  });

  it("keeps a dismissed flag as observed evidence, marked triaged", () => {
    const result = model({ injectionFlags: [injectionFlag({ dismissed: true })] });
    expect(result.layers[0].observed).toBe(true);
    expect(result.layers[0].observedThreats[0].evidence[0].triaged).toBe(true);
  });

  it("leaves an anomaly incident unmapped instead of forcing it onto a layer", () => {
    const result = model({ incidents: [incident({ type: "anomaly" })] });
    expect(result.counts.observedLayers).toBe(0);
    expect(result.unmappedSignals).toEqual([
      expect.objectContaining({ signal: "anomaly incident", href: "/incidents/inc-test-1" }),
    ]);
  });

  it("maps an assessed incident's AIVSS drivers to layers indirectly, naming no threat", () => {
    // LC:D + CP:C drives A2 (first ladder rule: LC direct/indirect with CP cross-session).
    const aivss = scoreAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "N", rh: "N", es: "W" });
    expect(aivss.effectClass).toBe("A2");
    const result = model({ incidents: [incident({ aivss })] });
    expect(result.counts.observedThreats).toBe(0);
    const l1 = result.layers[0];
    const l2 = result.layers[1];
    const l3 = result.layers[2];
    expect(l1.observed).toBe(true);
    expect(l1.indirectSignals.map((s) => s.metric)).toEqual(["lc"]);
    expect(l2.indirectSignals.map((s) => s.metric)).toEqual(["cp"]);
    expect(l3.indirectSignals.map((s) => s.metric)).toEqual(["lc"]);
    expect(result.layers[6].indirectSignals).toEqual([]);
  });

  it("lists an AX incident as unmapped — insufficient evidence implicates no layer", () => {
    const aivss = scoreAivss({ cvssBte: 5.0, lc: "X", cp: "N", ap: "N", rh: "N", es: "M" });
    expect(aivss.effectClass).toBe("AX");
    const result = model({ incidents: [incident({ aivss })] });
    expect(result.counts.observedLayers).toBe(0);
    expect(result.unmappedSignals).toEqual([
      expect.objectContaining({ signal: "AIVSS AX incident" }),
    ]);
  });

  it("resolves a policy-violation incident through its matched policy ids, indirectly", () => {
    const result = model({
      incidents: [
        incident({
          type: "policy-violation",
          evidence: { logs: [], signals: [], policyIds: ["p1"] },
        }),
      ],
      policies: [{ id: "p1", name: "PII Redaction", control: "NIST AI RMF - MAP-2", enabled: true }],
    });
    expect(result.counts.observedThreats).toBe(0);
    expect(result.layers[1].indirectSignals).toEqual([
      expect.objectContaining({ source: "policy-violation" }),
    ]);
    expect(result.layers[5].indirectSignals).toEqual([
      expect.objectContaining({ source: "policy-violation" }),
    ]);
    // The policy itself also covers both layers.
    expect(result.layers[1].covered).toBe(true);
    expect(result.layers[5].covered).toBe(true);
  });

  it("falls back to the incident-type mapping only when no finer evidence exists", () => {
    const result = model({ incidents: [incident({ type: "flooding" })] });
    expect(result.layers[3].observedThreats.map((o) => o.threat.id)).toEqual([
      "L4-denial-of-service-attacks",
    ]);
  });

  it("covers layers from enabled policies and ignores disabled ones", () => {
    const result = model({
      policies: [
        { name: "PII Redaction", control: "NIST AI RMF - MAP-2", enabled: true },
        { name: "Rate Limit", control: "NIST AI RMF - MEASURE-2", enabled: false },
      ],
    });
    expect(result.layers[1].coveringPolicies).toEqual(["PII Redaction"]);
    expect(result.layers[5].coveringPolicies).toEqual(["PII Redaction"]);
    expect(result.layers[3].covered).toBe(false);
    expect(result.counts.coveredLayers).toBe(2);
  });

  it("per-agent view: another agent's flags do not light up this agent", () => {
    const result = model({
      injectionFlags: [injectionFlag({ agentId: "agent-2" })],
      driftFlags: [driftFlag({ agentId: "agent-2" })],
      agentId: "agent-1",
    });
    expect(result.counts.observedLayers).toBe(0);
    const other = model({
      injectionFlags: [injectionFlag({ agentId: "agent-2" })],
      driftFlags: [driftFlag({ agentId: "agent-2" })],
      agentId: "agent-2",
    });
    expect(other.counts.observedLayers).toBe(3); // L1 + L3 (injection), L7 (drift; L3 also from drift)
  });

  it("agrees with the scorecard on which layers enabled policies cover", async () => {
    const policies: GovernancePolicy[] = [
      {
        id: "p1",
        name: "PII Redaction",
        description: "",
        control: "NIST AI RMF - MAP-2",
        version: "1.0.0",
        rule: { type: "action_only", allowActions: ["query"] },
        signature: "sig",
        enabled: true,
      },
      {
        id: "p2",
        name: "Tool Allowlist",
        description: "",
        control: "NIST AI RMF - MANAGE-2",
        version: "1.0.0",
        rule: { type: "action_only", allowActions: ["query"] },
        signature: "sig",
        enabled: true,
      },
    ];
    const maestroResult = model({ policies });
    const scorecard = await buildScorecard({
      agents: [],
      incidents: [],
      policies,
      audit: [],
      killSwitches: [],
      telemetryEvents: [],
      now: new Date("2026-11-28T12:00:00Z"),
    });
    expect(scorecard.maestroCoverage).toHaveLength(7);
    for (const coverage of scorecard.maestroCoverage) {
      const layer = maestroResult.layers.find((l) => l.name === coverage.layer);
      expect(layer?.covered).toBe(coverage.covered);
      expect(layer?.coveringPolicies).toEqual(coverage.policies);
    }
  });

  it("never emits a threat with no evidence behind it", () => {
    const result = model({
      injectionFlags: [injectionFlag()],
      driftFlags: [driftFlag()],
      incidents: [incident({ type: "flooding" })],
    });
    for (const layer of result.layers) {
      for (const observed of layer.observedThreats) {
        expect(observed.evidence.length).toBeGreaterThan(0);
        for (const item of observed.evidence) {
          expect(item.href.length).toBeGreaterThan(0);
          expect(item.id.length).toBeGreaterThan(0);
        }
      }
    }
  });
});
