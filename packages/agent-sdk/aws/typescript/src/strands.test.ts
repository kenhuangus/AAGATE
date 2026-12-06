/**
 * Unit tests for the Strands hooks. Offline, no AWS account, no
 * model key: hook callbacks are driven with fake events and a fake
 * telemetry sink.
 */
import { describe, expect, it } from "vitest";

import {
  AagateStrandsState,
  aagateHooks,
  describeToolResult,
} from "./strands.ts";

class FakeSink {
  events: { eventType: string; payload: Record<string, unknown> }[] = [];
  registrations: { name: string; model?: string; version?: string }[] = [];
  sendFailures = 0;
  registerFailures = 0;
  agentCounter = 0;

  async register(input: { name: string; model?: string; version?: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    if (this.registerFailures > 0) {
      this.registerFailures -= 1;
      throw new Error("registration refused");
    }
    this.registrations.push({
      name: input.name,
      model: input.model,
      version: input.version,
    });
    this.agentCounter += 1;
    return {
      agentId: `agent-test-${this.agentCounter}`,
      dashboardUrl: `http://localhost:9002/agent/agent-test-${this.agentCounter}`,
      did: `did:aagate:agent-test-${this.agentCounter}`,
      spiffeId: `spiffe://aagate/agent-test-${this.agentCounter}`,
    };
  }

  async sendTelemetryEvent(event: {
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    if (this.sendFailures > 0) {
      this.sendFailures -= 1;
      throw new Error("telemetry POST failed with 500.");
    }
    this.events.push(event);
  }
}

const agent = (name = "WeatherAgent") => ({ name });

const beforeInvocation = (name = "WeatherAgent") => ({ agent: agent(name) });
const afterInvocation = (name = "WeatherAgent") => ({ agent: agent(name) });

const beforeTool = (
  name = "get_weather",
  toolUseId = "call_1",
  input: Record<string, unknown> = { city: "Paris" },
) => ({
  agent: agent(),
  toolUse: { name, toolUseId, input },
});

const afterTool = (
  name = "get_weather",
  toolUseId = "call_1",
  result: Record<string, unknown> = {
    content: [{ text: "sunny in Paris" }],
    status: "success",
    toolUseId: "call_1",
  },
  error?: Error,
) => ({
  agent: agent(),
  toolUse: { name, toolUseId, input: { city: "Paris" } },
  result,
  ...(error !== undefined ? { error } : {}),
});

function makeState(sink: FakeSink, options: Record<string, unknown> = {}) {
  const errors: string[] = [];
  const state = new AagateStrandsState({
    baseUrl: "http://localhost:9002",
    name: "WeatherAgent",
    sink,
    onError: (message) => errors.push(message),
    heartbeatIntervalMs: 3_600_000,
    ...options,
  });
  return { state, errors };
}

describe("describeToolResult", () => {
  it("joins text blocks on success", () => {
    const { result, success, error } = describeToolResult(
      { content: [{ text: "sunny" }, { text: "in Paris" }], status: "success" },
      undefined,
    );
    expect(result).toBe("sunny\nin Paris");
    expect(success).toBe(true);
    expect(error).toBeUndefined();
  });

  it("marks an error status as a failed decision", () => {
    const { success, error } = describeToolResult(
      { content: [{ text: "weather service down" }], status: "error" },
      undefined,
    );
    expect(success).toBe(false);
    expect(error).toBe("weather service down");
  });

  it("marks an exception as a failed decision", () => {
    const { result, success, error } = describeToolResult(
      { content: [{ text: "partial" }], status: "success" },
      new Error("weather service down"),
    );
    expect(success).toBe(false);
    expect(error).toBe("weather service down");
    expect(result).toContain("weather service down");
  });

  it("summarizes a json block", () => {
    const { result, success } = describeToolResult(
      { content: [{ json: { temp: 21 } }], status: "success" },
      undefined,
    );
    expect(result).toContain("21");
    expect(success).toBe(true);
  });
});

describe("AagateStrandsState", () => {
  it("reports a full run with its tool call", async () => {
    const sink = new FakeSink();
    const { state, errors } = makeState(sink);
    state.onBeforeInvocation(beforeInvocation() as never);
    state.onBeforeToolCall(beforeTool() as never);
    state.onAfterToolCall(afterTool() as never);
    state.onAfterInvocation(afterInvocation() as never);
    await state.flush();

    expect(errors).toEqual([]);
    expect(sink.registrations).toEqual([
      { name: "WeatherAgent", model: "unknown", version: "strands-agents-1.27.0" },
    ]);
    const kinds = sink.events.map((event) => event.eventType);
    expect(kinds.filter((kind) => kind === "agent.heartbeat")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "tool.invocation")).toHaveLength(1);
    expect(kinds.filter((kind) => kind === "tool.decision")).toHaveLength(1);

    const invocation = sink.events.find(
      (event) => event.eventType === "tool.invocation",
    );
    const decision = sink.events.find(
      (event) => event.eventType === "tool.decision",
    );
    expect(invocation?.payload.tool).toBe("get_weather");
    expect(invocation?.payload.target).toBe("Paris");
    expect(decision?.payload.function_call_id).toBe("call_1");
    expect(decision?.payload.result).toBe("sunny in Paris");
    expect(decision?.payload.success).toBe(true);
    expect(decision?.payload.decision).toBe("allow");
    expect(decision?.payload.durationMs).toBeDefined();
  });

  it("reports a failing tool as a failed decision", async () => {
    const sink = new FakeSink();
    const { state } = makeState(sink);
    state.onBeforeInvocation(beforeInvocation() as never);
    state.onBeforeToolCall(beforeTool() as never);
    state.onAfterToolCall(
      afterTool(
        "get_weather",
        "call_1",
        {
          content: [{ text: "weather service down" }],
          status: "error",
          toolUseId: "call_1",
        },
        new Error("weather service down"),
      ) as never,
    );
    state.onAfterInvocation(afterInvocation() as never);
    await state.flush();

    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.function_call_id).toBe("call_1");
    expect(decisions[0]?.payload.success).toBe(false);
    expect(decisions[0]?.payload.error).toBe("weather service down");
  });

  it("falls back to the most recent pending call without a toolUseId", async () => {
    const sink = new FakeSink();
    const { state } = makeState(sink);
    state.onBeforeInvocation(beforeInvocation() as never);
    state.onBeforeToolCall(beforeTool("get_weather", "") as never);
    state.onAfterToolCall(afterTool("get_weather", "") as never);
    await state.flush();

    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.tool).toBe("get_weather");
    expect(decisions[0]?.payload.success).toBe(true);
  });

  it("registers once per agent name", async () => {
    const sink = new FakeSink();
    const { state } = makeState(sink);
    state.onBeforeInvocation(beforeInvocation("WeatherAgent") as never);
    state.onBeforeInvocation(beforeInvocation("WeatherAgent") as never);
    state.onBeforeInvocation(beforeInvocation("OtherAgent") as never);
    await state.flush();
    expect(sink.registrations.map((registration) => registration.name)).toEqual([
      "WeatherAgent",
      "OtherAgent",
    ]);
  });

  it("reports an MCP tool name verbatim", async () => {
    const sink = new FakeSink();
    const { state } = makeState(sink);
    state.onBeforeInvocation(beforeInvocation() as never);
    state.onBeforeToolCall(
      beforeTool("mcp__github__search_repositories", "call_1", {
        query: "aagate",
      }) as never,
    );
    state.onAfterToolCall(
      afterTool("mcp__github__search_repositories", "call_1", {
        content: [{ text: "[]" }],
        status: "success",
        toolUseId: "call_1",
      }) as never,
    );
    await state.flush();
    expect(
      sink.events
        .filter((event) => event.eventType === "tool.invocation")
        .map((event) => event.payload.tool),
    ).toEqual(["mcp__github__search_repositories"]);
  });

  it("never throws when telemetry fails or events are malformed", async () => {
    const sink = new FakeSink();
    sink.registerFailures = 1;
    sink.sendFailures = 100;
    const { state, errors } = makeState(sink);
    state.onBeforeInvocation(beforeInvocation() as never);
    state.onBeforeToolCall(beforeTool() as never);
    state.onAfterToolCall(afterTool() as never);
    state.onAfterInvocation(afterInvocation() as never);
    state.onBeforeToolCall({} as never);
    state.onAfterToolCall({} as never);
    state.onBeforeInvocation({} as never);
    await state.flush();
    expect(errors.some((message) => message.includes("registration failed"))).toBe(
      true,
    );
  });

  it("sends a periodic heartbeat while an invocation is active", async () => {
    const sink = new FakeSink();
    const { state } = makeState(sink, { heartbeatIntervalMs: 50 });
    state.onBeforeInvocation(beforeInvocation() as never);
    await new Promise((resolve) => setTimeout(resolve, 250));
    state.onAfterInvocation(afterInvocation() as never);
    await state.flush();
    const messages = sink.events
      .filter((event) => event.eventType === "agent.heartbeat")
      .map((event) => event.payload.message);
    expect(messages).toContain("Run started.");
    expect(messages).toContain("Run active.");
    expect(messages).toContain("Run finished.");
  });

  it("aagateHooks returns a state and an attach helper", () => {
    const { state, attach } = aagateHooks({
      baseUrl: "http://localhost:9002",
      sink: new FakeSink(),
    });
    expect(state).toBeInstanceOf(AagateStrandsState);
    expect(typeof attach).toBe("function");
  });
});
