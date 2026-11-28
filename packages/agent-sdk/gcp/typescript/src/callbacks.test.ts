/**
 * Unit tests for the GCP adapter callbacks. Offline, no GCP account,
 * no ADK install: callbacks are driven with fake inputs and a fake
 * telemetry sink.
 */
import { describe, expect, it } from "vitest";

import {
  AagateCallbackState,
  aagateCallbacks,
  buildToolDecisionEvent,
  describeToolTarget,
  responseError,
  summarizeResult,
  type TelemetryEventInput,
  type TelemetrySink,
} from "./callbacks.ts";
import type { BaseTool, Context } from "@google/adk";

class FakeSink implements TelemetrySink {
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

function fakeTool(name = "get_weather"): BaseTool {
  return { name } as unknown as BaseTool;
}

function fakeContext(
  overrides: Partial<Context> = {},
): Context {
  return {
    functionCallId: "call_1",
    invocationId: "inv-1",
    agentName: "WeatherAgent",
    ...overrides,
  } as unknown as Context;
}

function registeredState(sink = new FakeSink()): {
  state: AagateCallbackState;
  sink: FakeSink;
  errors: string[];
} {
  const errors: string[] = [];
  const state = new AagateCallbackState({
    baseUrl: "http://localhost:9002",
    sink,
    onError: (message) => errors.push(message),
  });
  state.onBeforeAgent(fakeContext({ functionCallId: undefined }));
  return { state, sink, errors };
}

describe("describeToolTarget", () => {
  it("prefers known fields", () => {
    expect(describeToolTarget("get_weather", { city: "Paris" })).toBe("Paris");
    expect(describeToolTarget("read_file", { file_path: "/a/b.txt" })).toBe("/a/b.txt");
    expect(
      describeToolTarget("fetch", { url: "https://example.com" }),
    ).toBe("https://example.com");
  });

  it("falls back to JSON then the tool name", () => {
    expect(describeToolTarget("todo", { todos: [{ content: "x" }] })).toContain("todos");
    expect(describeToolTarget("get_weather", undefined)).toBe("get_weather");
    expect(describeToolTarget("get_weather", {})).toBe("get_weather");
  });
});

describe("buildToolDecisionEvent", () => {
  it("builds the success decision shape", () => {
    const event = buildToolDecisionEvent("agent-1", {
      functionCallId: "call_9",
      tool: "get_weather",
      target: "Paris",
      result: '{"result": "sunny in Paris"}',
      success: true,
      durationMs: 12,
    });
    expect(event.eventType).toBe("tool.decision");
    const payload = event.payload as Record<string, unknown>;
    expect(payload.tool).toBe("get_weather");
    expect(payload.action).toBe("get_weather");
    expect(payload.function_call_id).toBe("call_9");
    expect(payload.decision).toBe("allow");
    expect(payload.success).toBe(true);
    expect(payload.durationMs).toBe(12);
  });

  it("carries the error on a failed decision", () => {
    const event = buildToolDecisionEvent("agent-1", {
      functionCallId: "call_9",
      tool: "get_weather",
      target: "Paris",
      result: "error: boom",
      success: false,
      error: "boom",
    });
    const payload = event.payload as Record<string, unknown>;
    expect(payload.success).toBe(false);
    expect(payload.error).toBe("boom");
    expect(payload.level).toBe("ERROR");
  });
});

describe("summarizeResult and responseError", () => {
  it("summarizes results and detects error responses", () => {
    expect(summarizeResult(undefined)).toBe("ok");
    expect(summarizeResult({})).toBe("ok");
    expect(summarizeResult({ result: "sunny in Paris" })).toContain("sunny in Paris");
    expect(responseError({ error: "city not found" })).toBe("city not found");
    expect(responseError({ result: "ok" })).toBeUndefined();
    expect(responseError(undefined)).toBeUndefined();
  });
});

describe("AagateCallbackState", () => {
  it("beforeAgent registers once per invocation and heartbeats", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const state = new AagateCallbackState({
      baseUrl: "http://localhost:9002",
      sink,
      onError: (message) => errors.push(message),
    });
    state.onBeforeAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
    expect(sink.registrations).toEqual(["WeatherAgent"]);
    expect(state.agentId).toBe("agent-test-1");
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0]?.eventType).toBe("agent.heartbeat");
    expect((sink.events[0]?.payload as Record<string, unknown>).message).toBe(
      "Run started.",
    );
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("registers once per invocationId, again for a new one", async () => {
    const sink = new FakeSink();
    const state = new AagateCallbackState({
      baseUrl: "http://localhost:9002",
      sink,
      onError: () => {},
    });
    state.onBeforeAgent(fakeContext({ invocationId: "inv-1" }));
    state.onBeforeAgent(fakeContext({ invocationId: "inv-1" }));
    await state.flush();
    expect(sink.registrations).toHaveLength(1);
    state.onBeforeAgent(fakeContext({ invocationId: "inv-2" }));
    await state.flush();
    expect(sink.registrations).toHaveLength(2);
    expect(state.agentId).toBe("agent-test-2");
    state.onAfterAgent(fakeContext());
    await state.flush();
  });

  it("afterAgent sends the final heartbeat and stops the timer", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
    const last = sink.events[sink.events.length - 1];
    expect(last?.eventType).toBe("agent.heartbeat");
    expect((last?.payload as Record<string, unknown>).message).toBe("Run finished.");
    expect(state.pending.size).toBe(0);
  });

  it("sends a periodic heartbeat while the run is active", async () => {
    const sink = new FakeSink();
    const state = new AagateCallbackState({
      baseUrl: "http://localhost:9002",
      sink,
      heartbeatIntervalMs: 25,
      onError: () => {},
    });
    state.onBeforeAgent(fakeContext({ functionCallId: undefined }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await state.flush();
    const messages = sink.events.map(
      (event) => (event.payload as Record<string, unknown>).message,
    );
    expect(messages).toContain("Run started.");
    expect(messages).toContain("Run active.");
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("beforeTool emits the invocation", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    const out = state.onBeforeTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
    });
    expect(out).toBeUndefined();
    await state.flush();
    // 1 run-started heartbeat + 1 invocation
    expect(sink.events).toHaveLength(2);
    const event = sink.events[1];
    expect(event?.eventType).toBe("tool.invocation");
    expect((event?.payload as Record<string, unknown>).tool).toBe("get_weather");
    expect((event?.payload as Record<string, unknown>).target).toBe("Paris");
    expect((event?.payload as Record<string, unknown>).agentId).toBe("agent-test-1");
    expect(state.pending.get("call_1")?.tool).toBe("get_weather");
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("afterTool emits the joined decision", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    state.onBeforeTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
    });
    const out = state.onAfterTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
      response: { result: "sunny in Paris" },
    });
    expect(out).toBeUndefined();
    await state.flush();
    expect(sink.events).toHaveLength(3);
    const [invocation, decision] = [sink.events[1], sink.events[2]];
    expect(invocation?.eventType).toBe("tool.invocation");
    expect(decision?.eventType).toBe("tool.decision");
    const payload = decision?.payload as Record<string, unknown>;
    expect(payload.function_call_id).toBe("call_1");
    expect(payload.tool).toBe("get_weather");
    expect(payload.target).toBe("Paris");
    expect(payload.success).toBe(true);
    expect(String(payload.result)).toContain("sunny in Paris");
    expect(payload.durationMs).toBeTypeOf("number");
    expect(state.pending.has("call_1")).toBe(false);
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("afterTool without beforeTool still emits a decision", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    state.onAfterTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
      response: { result: "sunny in Paris" },
    });
    await state.flush();
    expect(sink.events).toHaveLength(2);
    expect(sink.events[1]?.eventType).toBe("tool.decision");
    expect(
      (sink.events[1]?.payload as Record<string, unknown>).function_call_id,
    ).toBe("call_1");
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("an error response is a failed decision", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    state.onBeforeTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
    });
    state.onAfterTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
      response: { error: "weather service down" },
    });
    await state.flush();
    const decision = sink.events[2];
    expect(decision?.eventType).toBe("tool.decision");
    const payload = decision?.payload as Record<string, unknown>;
    expect(payload.success).toBe(false);
    expect(payload.error).toBe("weather service down");
    expect(payload.result).toBe("error: weather service down");
    expect(state.pending.has("call_1")).toBe(false);
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("a missing functionCallId still joins", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    const noId = fakeContext({ functionCallId: undefined });
    state.onBeforeTool({ tool: fakeTool(), args: { city: "Paris" }, context: noId });
    state.onAfterTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: noId,
      response: { result: "sunny in Paris" },
    });
    await state.flush();
    expect(sink.events).toHaveLength(3);
    const decision = sink.events[2];
    expect(decision?.eventType).toBe("tool.decision");
    expect((decision?.payload as Record<string, unknown>).tool).toBe("get_weather");
    expect((decision?.payload as Record<string, unknown>).success).toBe(true);
    expect(state.pending.size).toBe(0);
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("reports MCP tool names verbatim", async () => {
    const { state, sink } = registeredState();
    await state.flush();
    const mcpTool = "github__search_repositories";
    state.onBeforeTool({
      tool: fakeTool(mcpTool),
      args: { query: "aagate" },
      context: fakeContext(),
    });
    state.onAfterTool({
      tool: fakeTool(mcpTool),
      args: { query: "aagate" },
      context: fakeContext(),
      response: { result: "[]" },
    });
    await state.flush();
    expect(sink.events).toHaveLength(3);
    for (const event of sink.events.slice(1)) {
      expect((event.payload as Record<string, unknown>).tool).toBe(mcpTool);
    }
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("telemetry failures never throw out of a callback", async () => {
    const sink = new FakeSink();
    sink.sendFailures = 10;
    const errors: string[] = [];
    const state = new AagateCallbackState({
      baseUrl: "http://localhost:9002",
      sink,
      onError: (message) => errors.push(message),
    });
    state.onBeforeAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
    const out = state.onBeforeTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
    });
    expect(out).toBeUndefined();
    state.onAfterTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
      response: { error: "boom" },
    });
    await state.flush();
    expect(sink.events).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });

  it("registration failure drops events", async () => {
    const sink = new FakeSink();
    sink.registerFailures = 1;
    const errors: string[] = [];
    const state = new AagateCallbackState({
      baseUrl: "http://localhost:9002",
      sink,
      onError: (message) => errors.push(message),
    });
    state.onBeforeAgent(fakeContext({ functionCallId: undefined }));
    state.onBeforeTool({
      tool: fakeTool(),
      args: { city: "Paris" },
      context: fakeContext(),
    });
    await state.flush();
    expect(sink.events).toEqual([]);
    expect(errors.length).toBeGreaterThan(0);
    expect(state.agentId).toBeUndefined();
    state.onAfterAgent(fakeContext({ functionCallId: undefined }));
    await state.flush();
  });
});

describe("aagateCallbacks", () => {
  it("returns all four ADK callbacks", () => {
    const { callbacks, state } = aagateCallbacks({
      baseUrl: "http://localhost:9002",
    });
    expect(Object.keys(callbacks).sort()).toEqual([
      "afterAgentCallback",
      "afterToolCallback",
      "beforeAgentCallback",
      "beforeToolCallback",
    ]);
    expect(callbacks.beforeToolCallback).toBe(state.onBeforeTool);
    expect(callbacks.afterToolCallback).toBe(state.onAfterTool);
    expect(callbacks.beforeAgentCallback).toBe(state.onBeforeAgent);
    expect(callbacks.afterAgentCallback).toBe(state.onAfterAgent);
  });
});
