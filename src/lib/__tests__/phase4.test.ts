import { describe, expect, it, beforeEach } from "vitest";

import { scoreAivss } from "@/lib/aivss";
import {
  buildDigest,
  buildDigestText,
  parseWeekParam,
  weekEndOf,
  weekStartOf,
  type DigestInput,
} from "@/lib/digest";
import {
  aivssBandOf,
  buildScorecard,
  mapPolicyToLayers,
  scorecardToCsv,
} from "@/lib/scorecard";
import {
  buildViewUrl,
  deleteSavedView,
  parseSavedViews,
  SAVED_VIEW_PRESETS,
  serializeSavedViews,
  upsertSavedView,
} from "@/lib/saved-views";
import {
  parseRecentItems,
  recordRecentVisit,
  serializeRecentItems,
} from "@/lib/recent-items";
import {
  createIncident,
  listIncidents,
  resetIncidents,
  transitionIncident,
  type Incident,
} from "@/lib/incidents";
import type { Agent } from "@/lib/types";

const agent = (overrides: Partial<Agent> = {}): Agent => ({
  id: "agent-1",
  name: "Test Agent",
  type: "Autonomous Agent",
  status: "Online",
  riskScore: 10,
  lastCheckIn: "2026-11-23T10:00:00Z",
  model: "Test Model",
  version: "1.0.0",
  riskHistory: [],
  logs: [],
  policies: [],
  ...overrides,
});

const incident = (overrides: Partial<Incident> = {}): Incident => ({
  id: "inc-1",
  agentId: "agent-1",
  type: "anomaly",
  severity: "High",
  title: "Test incident",
  summary: "Something odd happened.",
  aivss: null,
  ssvcDecision: null,
  firstSeen: "2026-11-24T10:00:00Z",
  status: "New",
  evidence: { logs: [], signals: [], policyIds: [] },
  notes: [],
  ...overrides,
});

/** Monday 2026-11-23 00:00 UTC → Sunday 2026-11-29 23:59:59.999 UTC. */
const WEEK_START = new Date("2026-11-23T00:00:00.000Z");
const WEEK_END = new Date("2026-11-29T23:59:59.999Z");

const digestInput = (overrides: Partial<DigestInput> = {}): DigestInput => ({
  agents: [],
  incidents: [],
  audit: [],
  killSwitches: [],
  governanceEvents: [],
  telemetryEvents: [],
  weekStart: WEEK_START,
  weekEnd: WEEK_END,
  ...overrides,
});

describe("digest week window", () => {
  it("Monday start: any day in the week snaps to its Monday 00:00 UTC", () => {
    expect(weekStartOf(new Date("2026-11-25T15:30:00Z")).toISOString()).toBe(
      "2026-11-23T00:00:00.000Z"
    );
    expect(weekStartOf(new Date("2026-11-29T23:59:00Z")).toISOString()).toBe(
      "2026-11-23T00:00:00.000Z"
    );
    expect(weekStartOf(new Date("2026-11-23T00:00:00Z")).toISOString()).toBe(
      "2026-11-23T00:00:00.000Z"
    );
    // Sunday is the last day of its week, not the start of the next.
    expect(weekStartOf(new Date("2026-11-22T12:00:00Z")).toISOString()).toBe(
      "2026-11-16T00:00:00.000Z"
    );
  });

  it("week end is the Sunday 23:59:59.999 UTC of the same week", () => {
    expect(weekEndOf(WEEK_START).toISOString()).toBe("2026-11-29T23:59:59.999Z");
  });

  it("parseWeekParam snaps a mid-week date to Monday and rejects bad values", () => {
    expect(parseWeekParam("2026-11-25")?.toISOString()).toBe("2026-11-23T00:00:00.000Z");
    expect(parseWeekParam("2026-11-23")?.toISOString()).toBe("2026-11-23T00:00:00.000Z");
    expect(parseWeekParam("not-a-date")).toBeNull();
    expect(parseWeekParam("2026-02-30")).toBeNull();
    expect(parseWeekParam("")).toBeNull();
    expect(parseWeekParam(null)).toBeNull();
  });

  it("window boundaries are inclusive: Monday 00:00 and Sunday 23:59 count, outside does not", () => {
    const digest = buildDigest(
      digestInput({
        incidents: [
          incident({ id: "in", firstSeen: "2026-11-23T00:00:00Z" }),
          incident({ id: "edge", firstSeen: "2026-11-29T23:59:59Z" }),
          incident({ id: "out-before", firstSeen: "2026-11-22T23:59:59Z" }),
          incident({ id: "out-after", firstSeen: "2026-11-30T00:00:00Z" }),
        ],
      })
    );
    expect(digest.incidentsOpened.total).toBe(2);
    expect(digest.incidentsOpened.items.map((i) => i.id).sort()).toEqual(["edge", "in"]);
  });
});

describe("digest builder", () => {
  it("counts agents added from agent.registered telemetry in the window only", () => {
    const digest = buildDigest(
      digestInput({
        telemetryEvents: [
          {
            eventType: "agent.registered",
            timestamp: "2026-11-24T09:00:00Z",
            payload: { agent: { id: "a1", name: "Alpha" } },
          },
          {
            eventType: "agent.registered",
            timestamp: "2026-11-15T09:00:00Z",
            payload: { agent: { id: "a0", name: "Old" } },
          },
          {
            eventType: "agent.registered",
            timestamp: "2026-11-24T10:00:00Z",
            payload: { agent: { id: "a1", name: "Alpha" } },
          },
          {
            eventType: "agent.heartbeat",
            timestamp: "2026-11-24T10:00:00Z",
            payload: { agentId: "a2" },
          },
        ],
      })
    );
    expect(digest.agentsAdded).toEqual([
      { id: "a1", name: "Alpha", registeredAt: "2026-11-24T09:00:00Z" },
    ]);
    expect(digest.agentsAddedNote).toMatch(/no creation timestamp/);
  });

  it("incident counts equal listIncidents() filtered to the same window", () => {
    const incidents = [
      incident({ id: "i1", severity: "Critical", firstSeen: "2026-11-23T08:00:00Z" }),
      incident({ id: "i2", severity: "High", firstSeen: "2026-11-25T08:00:00Z" }),
      incident({ id: "i3", severity: "High", firstSeen: "2026-11-20T08:00:00Z" }),
      incident({ id: "i4", severity: "Low", firstSeen: "2026-11-29T08:00:00Z", status: "Resolved" }),
    ];
    const digest = buildDigest(digestInput({ incidents }));
    // Same source, same window filter as the Incidents page would apply.
    const expected = incidents.filter((i) => {
      const ms = new Date(i.firstSeen).getTime();
      return ms >= WEEK_START.getTime() && ms <= WEEK_END.getTime();
    });
    expect(digest.incidentsOpened.total).toBe(expected.length);
    const expectedBySeverity: Record<string, number> = {};
    for (const i of expected) {
      expectedBySeverity[i.severity] = (expectedBySeverity[i.severity] ?? 0) + 1;
    }
    expect(digest.incidentsOpened.bySeverity).toEqual(expectedBySeverity);
    expect(digest.incidentsCurrentlyResolved).toBe(1);
    expect(digest.incidentsCurrentlyOpen).toBe(3);
  });

  it("picks the highest-risk agent by riskScore", () => {
    const digest = buildDigest(
      digestInput({
        agents: [
          agent({ id: "low", name: "Low", riskScore: 12 }),
          agent({ id: "high", name: "High", riskScore: 88, status: "Warning" }),
          agent({ id: "mid", name: "Mid", riskScore: 55 }),
        ],
      })
    );
    expect(digest.highestRiskAgent).toEqual({
      id: "high",
      name: "High",
      riskScore: 88,
      status: "Warning",
    });
    expect(buildDigest(digestInput({ agents: [] })).highestRiskAgent).toBeNull();
  });

  it("counts policy changes and kill-switch activations in the window only", () => {
    const digest = buildDigest(
      digestInput({
        audit: [
          {
            id: "a1",
            timestamp: "2026-11-24T10:00:00Z",
            subject: { id: "agent-1", role: "admin" },
            action: "read",
            decision: "allow",
            matchedPolicies: ["gov-001"],
            explanation: "matched",
          },
          {
            id: "a2",
            timestamp: "2026-11-10T10:00:00Z",
            subject: { id: "agent-1", role: "admin" },
            action: "read",
            decision: "deny",
            matchedPolicies: [],
            explanation: "no match",
          },
        ],
        governanceEvents: [
          {
            eventType: "policy.violation",
            eventId: "e1",
            timestamp: "2026-11-26T10:00:00Z",
            agentId: "agent-1",
            summary: "PII redaction denied output.",
            severity: "High",
          },
          {
            eventType: "tool.invocation",
            eventId: "e2",
            timestamp: "2026-11-26T10:00:00Z",
            agentId: "agent-1",
            summary: "Not a policy event.",
            severity: "Low",
          },
        ],
        killSwitches: [
          { agentId: "agent-1", reason: "suspected exfiltration", activatedAt: "2026-11-27T10:00:00Z" },
          { agentId: "agent-2", reason: "old", activatedAt: "2026-11-01T10:00:00Z" },
        ],
      })
    );
    expect(digest.policyChanges.total).toBe(2);
    expect(digest.killSwitchActivations).toHaveLength(1);
    expect(digest.killSwitchActivations[0]).toMatchObject({ agentId: "agent-1" });
    expect(digest.dashboardLink).toBe("/");
  });

  it("empty week digest has zero counts and does not crash", () => {
    const digest = buildDigest(digestInput({}));
    expect(digest.incidentsOpened.total).toBe(0);
    expect(digest.agentsAdded).toEqual([]);
    expect(digest.policyChanges.total).toBe(0);
    expect(digest.killSwitchActivations).toEqual([]);
    expect(digest.highestRiskAgent).toBeNull();
    expect(digest.weekLabel).toBe("Nov 23 – Nov 29, 2026");
    const text = buildDigestText(digest);
    expect(text).toContain("Agents added: 0");
    expect(text).toContain("Incidents opened: 0");
    expect(text).toContain("Dashboard: /");
  });

  it("resolved-in-week counts only incidents resolved inside the window", () => {
    const digest = buildDigest(
      digestInput({
        incidents: [
          incident({ id: "r1", status: "Resolved", resolvedAt: "2026-11-25T10:00:00Z" }),
          incident({ id: "r2", status: "Resolved", resolvedAt: "2026-11-10T10:00:00Z" }),
          incident({ id: "r3", status: "New" }),
        ],
      })
    );
    expect(digest.incidentsResolvedInWeek).toEqual({ total: 1, ids: ["r1"] });
    expect(digest.incidentsCurrentlyResolved).toBe(2);
  });
});

describe("incident resolvedAt (Phase 4 option a)", () => {
  beforeEach(async () => {
    await resetIncidents();
  });

  it("transitionIncident stamps resolvedAt on Resolved and only then", async () => {
    const created = await createIncident({
      agentId: "agent-001",
      type: "anomaly",
      severity: "High",
      title: "Test anomaly",
      summary: "Something odd happened.",
      aivss: null,
      ssvcDecision: null,
      evidence: { logs: [], signals: [], policyIds: [] },
    });
    expect(created.resolvedAt).toBeUndefined();
    const acked = await transitionIncident(created.id, "Acknowledged");
    expect(acked.resolvedAt).toBeUndefined();
    const resolved = await transitionIncident(created.id, "Resolved");
    expect(resolved.status).toBe("Resolved");
    expect(typeof resolved.resolvedAt).toBe("string");
    // listIncidents returns the stamped incident.
    const listed = await listIncidents();
    expect(listed.find((i) => i.id === created.id)?.resolvedAt).toBe(resolved.resolvedAt);
  });
});

describe("scorecard builder", () => {
  const aivssA2 = scoreAivss({ cvssBte: 7.8, lc: "D", cp: "C", ap: "L", rh: "N", es: "W" });
  // A1 case: LC:D CP:S AP:N RH:N ES:M -> A1, U5, AIVSS 7.5 (Medium band).
  const a1Result = scoreAivss({ cvssBte: 5.0, lc: "D", cp: "S", ap: "N", rh: "N", es: "M" });

  it("AIVSS distribution covers assessed incidents only; not-assessed counted separately", async () => {
    expect(aivssA2.effectClass).toBe("A2");
    expect(aivssA2.aivss).toBe(9.5);
    expect(a1Result.effectClass).toBe("A1");
    const scorecard = await buildScorecard({
      agents: [agent({ id: "a", riskScore: 90 }), agent({ id: "b", riskScore: 20 })],
      incidents: [
        incident({ id: "s1", aivss: aivssA2 }),
        incident({ id: "s2", aivss: a1Result }),
        incident({ id: "s3", aivss: null }),
        incident({ id: "s4", aivss: null }),
      ],
      policies: [],
      audit: [],
      killSwitches: [],
      telemetryEvents: [],
      now: new Date("2026-11-28T12:00:00Z"),
    });
    expect(scorecard.aivssDistribution.assessedTotal).toBe(2);
    expect(scorecard.aivssDistribution.notAssessed).toBe(2);
    expect(scorecard.aivssDistribution.byEffectClass).toEqual({ A0: 0, A1: 1, A2: 1, AX: 0 });
    // A2 9.5 -> Critical band; A1 5.0 cvss -> AIVSS 7.5 -> High band.
    expect(scorecard.aivssDistribution.byBand).toEqual({
      None: 0,
      Low: 0,
      Medium: 0,
      High: 1,
      Critical: 1,
    });
    expect(scorecard.aivssBasis).toMatch(/incidents with an assessed AIVSS/);
    expect(scorecard.topRiskiestAgents[0]).toMatchObject({ id: "a", riskScore: 90 });
  });

  it("aivssBandOf follows the CVSS-style bands on the AIVSS value", () => {
    expect(aivssBandOf(0)).toBe("None");
    expect(aivssBandOf(3.9)).toBe("Low");
    expect(aivssBandOf(4.0)).toBe("Medium");
    expect(aivssBandOf(6.9)).toBe("Medium");
    expect(aivssBandOf(7.0)).toBe("High");
    expect(aivssBandOf(8.9)).toBe("High");
    expect(aivssBandOf(9.0)).toBe("Critical");
    expect(aivssBandOf(10)).toBe("Critical");
  });

  it("MAESTRO coverage maps enabled policies and shows unmapped ones", async () => {
    const scorecard = await buildScorecard({
      agents: [],
      incidents: [],
      policies: [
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
        {
          id: "p3",
          name: "Egress Allowlist",
          description: "",
          control: "NIST AI RMF - MANAGE-2",
          version: "1.0.0",
          rule: { type: "action_only", allowActions: ["query"] },
          signature: "sig",
          enabled: true,
        },
        {
          id: "p4",
          name: "Something Custom",
          description: "",
          control: "NIST AI RMF - CUSTOM-9",
          version: "1.0.0",
          rule: { type: "action_only", allowActions: ["query"] },
          signature: "sig",
          enabled: true,
        },
        {
          id: "p5",
          name: "Rate Limit",
          description: "",
          control: "NIST AI RMF - MEASURE-2",
          version: "1.0.0",
          rule: { type: "action_only", allowActions: ["query"] },
          signature: "sig",
          enabled: false,
        },
      ],
      audit: [],
      killSwitches: [{ agentId: "agent-1" }],
      telemetryEvents: [
        {
          eventType: "containment.executed",
          timestamp: "2026-11-27T10:00:00Z",
          payload: { agentId: "agent-1" },
        },
        {
          eventType: "containment.executed",
          timestamp: "2026-10-01T10:00:00Z",
          payload: { agentId: "agent-1" },
        },
      ],
      now: new Date("2026-11-28T12:00:00Z"),
    });
    const byLayer = new Map(scorecard.maestroCoverage.map((c) => [c.layer, c]));
    expect(scorecard.maestroCoverage).toHaveLength(7);
    expect(byLayer.get("Data Operations")?.covered).toBe(true);
    expect(byLayer.get("Data Operations")?.policies).toEqual(["PII Redaction", "Egress Allowlist"]);
    expect(byLayer.get("Agent Frameworks")?.covered).toBe(true);
    expect(byLayer.get("Agent Frameworks")?.policies).toEqual(["Tool Allowlist"]);
    expect(byLayer.get("Deployment & Infrastructure")?.covered).toBe(true);
    expect(byLayer.get("Deployment & Infrastructure")?.policies).toEqual(["Egress Allowlist"]);
    // PII Redaction also covers Security & Compliance as a second layer.
    expect(byLayer.get("Security & Compliance")?.covered).toBe(true);
    expect(byLayer.get("Security & Compliance")?.policies).toEqual(["PII Redaction"]);
    // Disabled Rate Limit does not cover Deployment & Infrastructure
    // beyond the Egress Allowlist, and no policy maps to the rest.
    expect(byLayer.get("Foundation Models")?.covered).toBe(false);
    expect(byLayer.get("Evaluation & Observability")?.covered).toBe(false);
    expect(byLayer.get("Agent Ecosystem")?.covered).toBe(false);
    // Unmapped bucket is shown, not hidden.
    expect(scorecard.unmappedPolicies).toEqual(["Something Custom"]);
    expect(scorecard.containment.killSwitchesActive).toBe(1);
    expect(scorecard.containment.containmentExecutedLast30Days).toBe(1);
  });

  it("30-day policy decision counts exclude older audit entries", async () => {
    const scorecard = await buildScorecard({
      agents: [],
      incidents: [],
      policies: [],
      audit: [
        {
          id: "a1",
          timestamp: "2026-11-27T10:00:00Z",
          subject: { id: "agent-1", role: "admin" },
          action: "read",
          decision: "allow",
          matchedPolicies: ["gov-001"],
          explanation: "matched",
        },
        {
          id: "a2",
          timestamp: "2026-11-27T11:00:00Z",
          subject: { id: "agent-1", role: "admin" },
          action: "write",
          decision: "deny",
          matchedPolicies: [],
          explanation: "no match",
        },
        {
          id: "a3",
          timestamp: "2026-09-01T10:00:00Z",
          subject: { id: "agent-1", role: "admin" },
          action: "read",
          decision: "deny",
          matchedPolicies: [],
          explanation: "old",
        },
      ],
      killSwitches: [],
      telemetryEvents: [],
      now: new Date("2026-11-28T12:00:00Z"),
    });
    expect(scorecard.policyDecisionsLast30Days).toEqual({ total: 2, allow: 1, deny: 1 });
  });

  it("mapPolicyToLayers matches by name and by NIST control", () => {
    expect(mapPolicyToLayers({ name: "PII Redaction", control: "NIST AI RMF - MAP-2" })).toEqual([
      "Data Operations",
      "Security & Compliance",
    ]);
    expect(mapPolicyToLayers({ name: "Human Approval for High-Risk Tools", control: "NIST AI RMF - GOVERN-3" })).toEqual([
      "Agent Frameworks",
      "Security & Compliance",
    ]);
    expect(mapPolicyToLayers({ name: "Rate Limit", control: "NIST AI RMF - MEASURE-2" })).toEqual([
      "Deployment & Infrastructure",
    ]);
    expect(mapPolicyToLayers({ name: "Data Access Control", control: "NIST AI RMF - GOVERN-1" })).toEqual([
      "Data Operations",
      "Security & Compliance",
    ]);
    expect(mapPolicyToLayers({ name: "Totally Custom", control: "NIST AI RMF - CUSTOM-9" })).toEqual([]);
  });

  it("CSV export carries every scorecard section", async () => {
    const scorecard = await buildScorecard({
      agents: [agent({ riskScore: 90 })],
      incidents: [incident({ aivss: aivssA2 }), incident({ aivss: null })],
      policies: [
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
      ],
      audit: [],
      killSwitches: [],
      telemetryEvents: [],
      now: new Date("2026-11-28T12:00:00Z"),
    });
    const csv = scorecardToCsv(scorecard);
    expect(csv).toContain("section,metric,key,value");
    expect(csv).toContain("aivss,assessedTotal,,1");
    expect(csv).toContain("aivss,notAssessed,,1");
    expect(csv).toContain("aivss,byEffectClass,A2,1");
    expect(csv).toContain("maestro,coverage,Data Operations,covered: PII Redaction");
    expect(csv).toContain("maestro,coverage,Foundation Models,not covered");
    expect(csv).toContain("policy,decisionsLast30Days,total,0");
    expect(csv).toContain("containment,killSwitchesActive,,0");
    expect(csv).toContain("agents,byStatus,Online,1");
    expect(csv).toContain("agents,top1,Test Agent (agent-1),90");
  });
});

describe("saved views", () => {
  it("save → serialize → reload → same query string (round-trip)", () => {
    const views = upsertSavedView([], {
      name: "My high-risk agents",
      path: "/",
      query: "mode=live&riskBand=high&sort=risk-desc",
    });
    const stored = serializeSavedViews(views);
    const reloaded = parseSavedViews(stored);
    expect(reloaded).toEqual(views);
    expect(buildViewUrl(reloaded[0])).toBe("/?mode=live&riskBand=high&sort=risk-desc");
    // Saving a view with the same name replaces it, and deleting removes it.
    const replaced = upsertSavedView(reloaded, {
      name: "My high-risk agents",
      path: "/",
      query: "mode=live&riskBand=high&sort=risk-desc&q=relay",
    });
    expect(replaced).toHaveLength(1);
    expect(buildViewUrl(replaced[0])).toBe("/?mode=live&riskBand=high&sort=risk-desc&q=relay");
    expect(deleteSavedView(replaced, "My high-risk agents")).toEqual([]);
  });

  it("presets point at the right pages with the right filters", () => {
    expect(SAVED_VIEW_PRESETS).toHaveLength(2);
    const highRisk = SAVED_VIEW_PRESETS.find((v) => v.name === "My high-risk agents");
    expect(buildViewUrl(highRisk!)).toBe("/?mode=live&riskBand=high&sort=risk-desc");
    const critical = SAVED_VIEW_PRESETS.find((v) => v.name === "Unacknowledged Critical");
    expect(buildViewUrl(critical!)).toBe("/incidents?status=New&severity=Critical");
  });

  it("parseSavedViews tolerates empty and corrupt storage", () => {
    expect(parseSavedViews(null)).toEqual([]);
    expect(parseSavedViews("")).toEqual([]);
    expect(parseSavedViews("{not json")).toEqual([]);
    expect(parseSavedViews(JSON.stringify([{ name: "x" }]))).toEqual([]);
  });
});

describe("recent items", () => {
  it("records visits newest-first, de-duplicates, caps at 5", () => {
    let items = recordRecentVisit([], { kind: "agent", id: "a1", name: "Alpha", href: "/agent/a1" }, "2026-11-28T10:00:00Z");
    items = recordRecentVisit(items, { kind: "incident", id: "i1", name: "Anomaly", href: "/incidents/i1" }, "2026-11-28T10:01:00Z");
    items = recordRecentVisit(items, { kind: "agent", id: "a1", name: "Alpha", href: "/agent/a1" }, "2026-11-28T10:02:00Z");
    expect(items).toHaveLength(2);
    expect(items[0].id).toBe("a1");
    expect(items[0].visitedAt).toBe("2026-11-28T10:02:00Z");
    for (let n = 2; n <= 6; n++) {
      items = recordRecentVisit(
        items,
        { kind: "agent", id: `a${n}`, name: `Agent ${n}`, href: `/agent/a${n}` },
        `2026-11-28T10:0${n}:00Z`
      );
    }
    expect(items).toHaveLength(5);
    expect(items.map((i) => i.id)).toEqual(["a6", "a5", "a4", "a3", "a2"]);
  });

  it("serialize → parse round-trips, corrupt storage parses to []", () => {
    const items = recordRecentVisit([], { kind: "agent", id: "a1", name: "Alpha", href: "/agent/a1" });
    expect(parseRecentItems(serializeRecentItems(items))).toEqual(items);
    expect(parseRecentItems("{bad")).toEqual([]);
  });
});
