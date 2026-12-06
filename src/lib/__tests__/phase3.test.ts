import { describe, expect, it } from "vitest";

import { diffConfig, diffConfigsFromJson } from "@/lib/config-diff";
import {
  DEFAULT_ALERT_RULES,
  evaluateAlerts,
  type AlertAgentInput,
} from "@/lib/alert-manager";
import {
  buildHeartbeatEvent,
  buildRegistrationPayload,
  buildReportEvent,
  buildToolCallEvent,
} from "../../../packages/agent-sdk/typescript/src/index";
import { buildToolTimeline } from "@/lib/tool-timeline";
import type { TelemetryEvent } from "@/lib/telemetry-stream";

const now = new Date("2026-11-28T12:00:00Z");

const agent = (overrides: Partial<AlertAgentInput> = {}): AlertAgentInput => ({
  id: "agent-1",
  name: "Test Agent",
  riskScore: 10,
  ...overrides,
});

const heartbeat = (agentId: string, timestamp: string): TelemetryEvent => ({
  eventType: "agent.heartbeat",
  timestamp,
  payload: { agentId, message: "ok", level: "INFO" },
});

describe("config-diff", () => {
  it("plan acceptance: 1 added permission + 1 changed parameter = exactly 2 differences", () => {
    const production = {
      name: "Janus",
      version: "1.2.3",
      model: "Gemini 2.0-Flash",
      permissions: ["read:database", "write:logs", "api:external"],
      parameters: { temperature: 0.7, max_tokens: 1024 },
    };
    const shadow = {
      name: "Janus",
      version: "1.2.3",
      model: "Gemini 2.0-Flash",
      permissions: ["read:database", "write:logs", "api:external", "api:billing"],
      parameters: { temperature: 0.7, max_tokens: 2048 },
    };
    const differences = diffConfig(production, shadow);
    expect(differences).toHaveLength(2);
    expect(differences.map((d) => d.kind).sort()).toEqual([
      "added-permission",
      "changed-parameter",
    ]);
    const added = differences.find((d) => d.kind === "added-permission");
    expect(added).toMatchObject({ permission: "api:billing" });
    const changed = differences.find((d) => d.kind === "changed-parameter");
    expect(changed).toMatchObject({ parameter: "max_tokens", from: 1024, to: 2048 });
  });

  it("no differences for identical configs", () => {
    const config = {
      name: "Janus",
      version: "1.2.3",
      model: "Gemini 2.0-Flash",
      permissions: ["read:database"],
      parameters: { temperature: 0.7 },
    };
    expect(diffConfig(config, structuredClone(config))).toEqual([]);
  });

  it("reports removed permissions, removed parameters, and name/version/model changes", () => {
    const differences = diffConfig(
      {
        name: "Janus",
        version: "1.2.3",
        model: "Model A",
        permissions: ["read:database", "api:old"],
        parameters: { temperature: 0.7, retired: 1 },
      },
      {
        name: "Janus",
        version: "1.2.4-shadow",
        model: "Model B",
        permissions: ["read:database"],
        parameters: { temperature: 0.7 },
      }
    );
    expect(differences.map((d) => d.kind).sort()).toEqual([
      "changed-field",
      "changed-field",
      "removed-parameter",
      "removed-permission",
    ]);
  });

  it("invalid JSON throws a clear error naming the side", () => {
    expect(() => diffConfigsFromJson("{not json", "{}")).toThrow(
      /Production config is not valid JSON/
    );
    expect(() => diffConfigsFromJson("{}", "{also bad")).toThrow(
      /Shadow config is not valid JSON/
    );
    expect(() => diffConfigsFromJson("[]", "{}")).toThrow(/must be a JSON object/);
  });

  it("diffConfigsFromJson parses and diffs valid JSON", () => {
    const differences = diffConfigsFromJson(
      JSON.stringify({ name: "A", version: "1", permissions: [], parameters: {} }),
      JSON.stringify({ name: "A", version: "1", permissions: ["x"], parameters: {} })
    );
    expect(differences).toHaveLength(1);
    expect(differences[0]?.kind).toBe("added-permission");
  });
});

describe("alert rules", () => {
  it("risk score over 70 fires with the agent name, score, and agent link", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 85 })],
      events: [],
      killSwitches: [],
      now,
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      ruleId: "risk-over-70",
      agentName: "Test Agent",
      score: 85,
      link: "/agent/agent-1",
    });
  });

  it("risk score of exactly 70 does not fire", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 70 })],
      events: [],
      killSwitches: [],
      now,
    });
    expect(alerts).toEqual([]);
  });

  it("a muted agent does not fire", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 95 })],
      events: [],
      killSwitches: [],
      now,
      mutes: [{ agentId: "agent-1" }],
    });
    expect(alerts).toEqual([]);
  });

  it("an expired mute does not suppress", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 95 })],
      events: [],
      killSwitches: [],
      now,
      mutes: [{ agentId: "agent-1", until: "2026-11-28T11:00:00Z" }],
    });
    expect(alerts).toHaveLength(1);
  });

  it("quiet hours suppress all alerts", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 95 })],
      events: [],
      killSwitches: [{ agentId: "agent-1", reason: "bad", activatedAt: now.toISOString() }],
      now: new Date("2026-11-28T23:30:00Z"),
      quietHours: { enabled: true, start: "22:00", end: "07:00" },
    });
    expect(alerts).toEqual([]);
  });

  it("outside quiet hours the same state fires", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 95 })],
      events: [],
      killSwitches: [],
      now: new Date("2026-11-28T12:00:00Z"),
      quietHours: { enabled: true, start: "22:00", end: "07:00" },
    });
    expect(alerts).toHaveLength(1);
  });

  it("no heartbeat for 10 minutes fires at 11 minutes and not at 9 minutes", () => {
    const at11 = evaluateAlerts({
      agents: [agent()],
      events: [heartbeat("agent-1", "2026-11-28T11:49:00Z")],
      killSwitches: [],
      now,
    });
    expect(at11.map((a) => a.ruleId)).toContain("no-heartbeat-10m");

    const at9 = evaluateAlerts({
      agents: [agent()],
      events: [heartbeat("agent-1", "2026-11-28T11:51:00Z")],
      killSwitches: [],
      now,
    });
    expect(at9.map((a) => a.ruleId)).not.toContain("no-heartbeat-10m");
  });

  it("no heartbeat data at all does not fire the heartbeat rule", () => {
    const alerts = evaluateAlerts({
      agents: [agent()],
      events: [],
      killSwitches: [],
      now,
    });
    expect(alerts.map((a) => a.ruleId)).not.toContain("no-heartbeat-10m");
  });

  it("kill switch fires with the quarantine reason", () => {
    const alerts = evaluateAlerts({
      agents: [agent()],
      events: [],
      killSwitches: [
        { agentId: "agent-1", reason: "suspected exfiltration", activatedAt: now.toISOString() },
      ],
      now,
    });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ ruleId: "kill-switch" });
    expect(alerts[0]?.message).toContain("suspected exfiltration");
  });

  it("a disabled rule does not fire", () => {
    const rules = DEFAULT_ALERT_RULES.map((r) =>
      r.id === "risk-over-70" ? { ...r, enabled: false } : r
    );
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 99 })],
      events: [],
      killSwitches: [],
      now,
      rules,
    });
    expect(alerts).toEqual([]);
  });

  it("carries the SSVC/BOD decision where one is supplied", () => {
    const alerts = evaluateAlerts({
      agents: [agent({ riskScore: 85 })],
      events: [],
      killSwitches: [],
      now,
      ssvcDecisions: { "agent-1": "14D" },
    });
    expect(alerts[0]?.ssvcDecision).toBe("14D");
  });
});

describe("SDK payload builders (TypeScript)", () => {
  it("registration payload carries id, name, model, version, capabilities, publicKey", () => {
    const payload = buildRegistrationPayload({
      name: "Report Summarizer",
      model: "Gemini 2.0-Flash",
      version: "1.0.0",
      capabilities: ["summarize"],
    });
    expect(payload.name).toBe("Report Summarizer");
    expect(payload.model).toBe("Gemini 2.0-Flash");
    expect(payload.version).toBe("1.0.0");
    expect(payload.capabilities).toEqual(["summarize"]);
    expect(payload.id).toMatch(/^report-summarizer-[a-z0-9]{6}$/);
    expect(typeof payload.publicKey).toBe("string");
    expect(payload.publicKey.length).toBeGreaterThan(0);
  });

  it("heartbeat event shape", () => {
    const event = buildHeartbeatEvent("agent-1");
    expect(event.eventType).toBe("agent.heartbeat");
    expect(event.payload).toEqual({ agentId: "agent-1", message: "Agent heartbeat.", level: "INFO" });
    expect(typeof event.timestamp).toBe("string");
  });

  it("tool call event shape", () => {
    const event = buildToolCallEvent("agent-1", {
      tool: "summarize",
      target: "https://example.com/report",
      result: "ok",
    });
    expect(event.eventType).toBe("tool.invocation");
    expect(event.payload.agentId).toBe("agent-1");
    expect(event.payload.tool).toBe("summarize");
    expect(event.payload.target).toBe("https://example.com/report");
    expect(event.payload.result).toBe("ok");
    expect(typeof event.payload.message).toBe("string");
    expect(event.payload.level).toBe("INFO");
  });

  it("reportEvent maps anomaly and policy-violation to the right event types", () => {
    const anomaly = buildReportEvent("agent-1", {
      type: "anomaly",
      severity: "High",
      message: "Odd loop detected.",
    });
    expect(anomaly.eventType).toBe("agent.anomaly.detected");
    expect(anomaly.payload).toMatchObject({
      agentId: "agent-1",
      severity: "High",
      message: "Odd loop detected.",
    });

    const violation = buildReportEvent("agent-1", {
      type: "policy-violation",
      severity: "Critical",
      message: "PII sent to an unapproved channel.",
    });
    expect(violation.eventType).toBe("policy.violation");
    expect(violation.payload).toMatchObject({ agentId: "agent-1", severity: "Critical" });
  });
});

describe("tool timeline", () => {
  it("shows tool calls in order with decision and policy ids, and no invented score", () => {
    const events: TelemetryEvent[] = [
      {
        eventType: "tool.invocation",
        timestamp: "2026-11-28T10:00:00Z",
        payload: {
          agentId: "agent-1",
          tool: "summarize",
          target: "https://example.com/report",
          result: "ok",
          message: "Tool summarize called.",
          level: "INFO",
        },
      },
      {
        eventType: "tool.invocation",
        timestamp: "2026-11-28T10:01:00Z",
        payload: {
          agentId: "agent-1",
          tool: { name: "fetch", target: "https://blocked.example/x", method: "GET" },
          policy: { decision: "deny", policyIds: ["killswitch"] },
        },
      },
      {
        eventType: "tool.invocation",
        timestamp: "2026-11-28T10:02:00Z",
        payload: { agentId: "agent-2", tool: "other", target: "https://example.com", result: "ok" },
      },
    ];
    const timeline = buildToolTimeline(events, "agent-1");
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({
      tool: "summarize",
      target: "https://example.com/report",
      decision: "unknown",
      policyIds: [],
      aivssScore: null,
    });
    expect(timeline[1]).toMatchObject({
      tool: "fetch",
      target: "https://blocked.example/x",
      decision: "deny",
      policyIds: ["killswitch"],
      aivssScore: null,
    });
  });

  it("shows the AIVSS score only when the event carries one", () => {
    const events: TelemetryEvent[] = [
      {
        eventType: "tool.decision",
        timestamp: "2026-11-28T10:00:00Z",
        payload: {
          agentId: "agent-1",
          tool: "fetch",
          target: "https://example.com",
          decision: "allow",
          policyIds: ["p1"],
          aivssScore: 7.1,
        },
      },
    ];
    expect(buildToolTimeline(events, "agent-1")[0]?.aivssScore).toBe(7.1);
  });
});
