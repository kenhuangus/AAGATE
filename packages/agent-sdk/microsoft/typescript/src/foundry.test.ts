/**
 * Unit tests for the Foundry run-steps poller (TypeScript). Offline,
 * no Azure account, no SDK install: the poller is driven with the
 * recorded run-step JSON fixtures shared with the Python adapter.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FoundryPoller,
  describeStepToolCall,
  parseRunStepsResponse,
} from "./foundry.ts";
import type { TelemetryEventInput } from "./foundry.ts";

function loadFixture(name: string): unknown {
  const url = new URL(`../../python/tests/fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf-8"));
}

class FakeSink {
  events: TelemetryEventInput[] = [];
  registrations: string[] = [];
  sendFailures = 0;
  registerFailures = 0;
  agentCounter = 0;

  async register(input: { name: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    if (this.registerFailures > 0) {
      this.registerFailures -= 1;
      throw new Error("registration refused");
    }
    this.registrations.push(input.name);
    this.agentCounter += 1;
    return {
      agentId: `agent-test-${this.agentCounter}`,
      dashboardUrl: `http://localhost:9002/agent/agent-test-${this.agentCounter}`,
      did: `did:aagate:agent-test-${this.agentCounter}`,
      spiffeId: `spiffe://aagate/agent-test-${this.agentCounter}`,
    };
  }

  async sendTelemetryEvent(event: TelemetryEventInput): Promise<void> {
    if (this.sendFailures > 0) {
      this.sendFailures -= 1;
      throw new Error("telemetry POST failed with 500.");
    }
    this.events.push(event);
  }
}

describe("describeStepToolCall", () => {
  it("maps a function call (no output in the step payload)", () => {
    const { tool, target, result } = describeStepToolCall({
      id: "call_1",
      type: "function",
      function: { name: "get_weather", arguments: '{"city": "Paris"}' },
    });
    expect(tool).toBe("get_weather");
    expect(target).toBe("Paris");
    expect(result).toBe("ok");
  });

  it("maps an MCP call with its server label", () => {
    const { tool, target, result } = describeStepToolCall({
      id: "call_4",
      type: "mcp",
      name: "search_repositories",
      arguments: '{"query": "aagate"}',
      output: "[]",
      server_label: "github",
    });
    expect(tool).toBe("mcp.github.search_repositories");
    expect(target).toBe("aagate");
    expect(result).toBe("[]");
  });

  it("maps a code-interpreter call from its logs", () => {
    const { tool, target, result } = describeStepToolCall({
      id: "call_2",
      type: "code_interpreter",
      code_interpreter: { input: "1 + 1", outputs: [{ type: "logs", logs: "2" }] },
    });
    expect(tool).toBe("code_interpreter");
    expect(target).toBe("1 + 1");
    expect(result).toBe("2");
  });

  it("maps an empty file_search object gracefully", () => {
    const { tool, target, result } = describeStepToolCall({
      id: "call_3",
      type: "file_search",
      file_search: {},
    });
    expect(tool).toBe("file_search");
    expect(target).toBe("file_search");
    expect(result).toBe("0 result(s)");
  });

  it("maps an Azure function call", () => {
    const { tool, target, result } = describeStepToolCall({
      id: "call_21",
      type: "azure_function",
      azure_function: { name: "WeatherLookup", arguments: '{"city": "Nowhere"}', output: "storm" },
    });
    expect(tool).toBe("azure_function.WeatherLookup");
    expect(target).toBe("Nowhere");
    expect(result).toBe("storm");
  });

  it("reports an unknown type instead of dropping it", () => {
    expect(describeStepToolCall({ id: "call_9", type: "deep_research", output: "done" }).tool).toBe(
      "deep_research",
    );
  });
});

describe("parseRunStepsResponse", () => {
  it("parses the list response and a bare list", () => {
    const payload = loadFixture("run_steps_completed.json");
    expect(parseRunStepsResponse(payload)).toHaveLength(4);
    expect(parseRunStepsResponse(parseRunStepsResponse(payload))).toHaveLength(4);
    expect(parseRunStepsResponse({})).toEqual([]);
    expect(parseRunStepsResponse(null)).toEqual([]);
  });
});

describe("FoundryPoller", () => {
  function makePoller(fixtureName: string, run?: Record<string, unknown>) {
    const steps = parseRunStepsResponse(loadFixture(fixtureName));
    const sink = new FakeSink();
    const errors: string[] = [];
    const poller = new FoundryPoller({
      baseUrl: "http://localhost:9002",
      stepsFetcher: async () => steps,
      runFetcher: run ? async () => run : undefined,
      name: "WeatherAgent",
      sink,
      onError: (message) => errors.push(message),
    });
    return { poller, sink, errors };
  }

  it("reports all tool calls of a completed run", async () => {
    const { poller, sink, errors } = makePoller("run_steps_completed.json");
    const counts = await poller.pollRun("thread_1", "run_1");
    expect(errors).toEqual([]);
    expect(counts).toEqual({ newInvocations: 5, newDecisions: 5, inProgressSteps: 0 });
    expect(sink.registrations).toEqual(["asst_weather"]);
    const invocations = sink.events.filter((e) => e.eventType === "tool.invocation");
    const decisions = sink.events.filter((e) => e.eventType === "tool.decision");
    expect(invocations).toHaveLength(5);
    expect(decisions).toHaveLength(5);
    expect(new Set(invocations.map((e) => e.payload.tool))).toEqual(
      new Set(["get_weather", "code_interpreter", "file_search", "mcp.github.search_repositories", "bing_grounding"]),
    );
    expect(new Set(invocations.map((e) => e.payload.function_call_id))).toEqual(
      new Set(decisions.map((e) => e.payload.function_call_id)),
    );
    for (const decision of decisions) {
      expect(decision.payload.success).toBe(true);
      expect(decision.payload.decision).toBe("allow");
      expect(decision.payload.run_step_id).toBeDefined();
    }
    expect(
      decisions.find((e) => e.payload.function_call_id === "call_1")?.payload.durationMs,
    ).toBe(3000);
  });

  it("is idempotent across polls", async () => {
    const { poller, sink } = makePoller("run_steps_completed.json");
    await poller.pollRun("thread_1", "run_1");
    const counts = await poller.pollRun("thread_1", "run_1");
    expect(counts).toEqual({ newInvocations: 0, newDecisions: 0, inProgressSteps: 0 });
    expect(sink.events.filter((e) => e.eventType === "tool.invocation")).toHaveLength(5);
    expect(sink.events.filter((e) => e.eventType === "tool.decision")).toHaveLength(5);
  });

  it("reports invocation only for an in-progress step", async () => {
    const { poller, sink } = makePoller("run_steps_in_progress.json");
    const counts = await poller.pollRun("thread_2", "run_2");
    expect(counts).toEqual({ newInvocations: 1, newDecisions: 0, inProgressSteps: 1 });
    expect(sink.events.some((e) => e.eventType === "tool.invocation")).toBe(true);
    expect(sink.events.some((e) => e.eventType === "tool.decision")).toBe(false);
  });

  it("reports failed decisions for a failed step", async () => {
    const { poller, sink } = makePoller("run_steps_failed.json");
    const counts = await poller.pollRun("thread_3", "run_3");
    expect(counts).toEqual({ newInvocations: 2, newDecisions: 2, inProgressSteps: 0 });
    const decisions = sink.events.filter((e) => e.eventType === "tool.decision");
    expect(decisions).toHaveLength(2);
    for (const decision of decisions) {
      expect(decision.payload.success).toBe(false);
      expect(decision.payload.error).toBe("The function get_weather failed.");
    }
    expect(new Set(decisions.map((e) => e.payload.tool))).toEqual(
      new Set(["get_weather", "azure_function.WeatherLookup"]),
    );
  });

  it("never throws on a fetch failure", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const poller = new FoundryPoller({
      baseUrl: "http://localhost:9002",
      stepsFetcher: async () => {
        throw new Error("network down");
      },
      sink,
      onError: (message) => errors.push(message),
    });
    const counts = await poller.pollRun("thread_1", "run_1");
    expect(counts).toEqual({ newInvocations: 0, newDecisions: 0, inProgressSteps: 0 });
    expect(sink.events).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it("pollUntilTerminal returns the run status", async () => {
    const { poller, sink } = makePoller("run_steps_completed.json", { status: "completed" });
    const status = await poller.pollUntilTerminal("thread_1", "run_1", 10, 5000);
    expect(status).toBe("completed");
    expect(sink.events.some((e) => e.eventType === "agent.heartbeat")).toBe(true);
    expect(sink.events.some((e) => e.eventType === "tool.decision")).toBe(true);
  });

  it("pollUntilTerminal times out", async () => {
    const { poller } = makePoller("run_steps_in_progress.json", { status: "in_progress" });
    const status = await poller.pollUntilTerminal("thread_1", "run_1", 10, 50);
    expect(status).toBe("timeout");
  });
});
