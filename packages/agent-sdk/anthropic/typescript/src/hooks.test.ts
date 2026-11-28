/**
 * Unit tests for the Anthropic adapter hooks. Offline, no API key, no
 * Claude Code CLI: hook callbacks are driven with fake inputs and a fake
 * telemetry sink.
 */
import { describe, expect, it, vi } from "vitest";

import {
  AagateHookState,
  aagateHooks,
  buildToolDecisionEvent,
  describeToolTarget,
  mergeCliEnv,
  type TelemetryEventInput,
  type TelemetrySink,
} from "./hooks.ts";
import type { ExitReason } from "@anthropic-ai/claude-agent-sdk";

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

const baseInput = {
  session_id: "session-1",
  transcript_path: "/tmp/transcript.jsonl",
  cwd: "/tmp/work",
} as const;

function preToolUse(tool = "Read", toolInput: unknown = { file_path: "/tmp/work/a.txt" }) {
  return {
    ...baseInput,
    hook_event_name: "PreToolUse" as const,
    tool_name: tool,
    tool_input: toolInput,
    tool_use_id: "toolu_1",
  };
}

function postToolUse(toolUseId = "toolu_1") {
  return {
    ...baseInput,
    hook_event_name: "PostToolUse" as const,
    tool_name: "Read",
    tool_input: { file_path: "/tmp/work/a.txt" },
    tool_response: "file contents",
    tool_use_id: toolUseId,
    duration_ms: 42,
  };
}

function postToolUseFailure(toolUseId = "toolu_1", error = "Bash exited with code 1") {
  return {
    ...baseInput,
    hook_event_name: "PostToolUseFailure" as const,
    tool_name: "Bash",
    tool_input: { command: "false" },
    tool_use_id: toolUseId,
    error,
    duration_ms: 7,
  };
}

function sessionStart(sessionId = "session-1") {
  return {
    ...baseInput,
    session_id: sessionId,
    hook_event_name: "SessionStart" as const,
    source: "startup" as const,
    model: "claude-opus-4-6",
  };
}

function sessionEnd(reason: ExitReason = "logout") {
  return {
    ...baseInput,
    hook_event_name: "SessionEnd" as const,
    reason,
  };
}

async function registeredState(sink = new FakeSink()): Promise<{
  state: AagateHookState;
  sink: FakeSink;
}> {
  const errors: string[] = [];
  const state = new AagateHookState({
    baseUrl: "http://localhost:9002",
    sink,
    onError: (message) => errors.push(message),
  });
  state.onSessionStart(sessionStart());
  await state.flush();
  return { state, sink };
}

describe("describeToolTarget", () => {
  it("prefers file_path, then command, then url", () => {
    expect(describeToolTarget("Read", { file_path: "/a/b.txt" })).toBe("/a/b.txt");
    expect(describeToolTarget("Bash", { command: "ls -la" })).toBe("ls -la");
    expect(describeToolTarget("WebFetch", { url: "https://example.com" })).toBe(
      "https://example.com",
    );
  });

  it("falls back to a JSON snippet, then the tool name", () => {
    expect(describeToolTarget("TodoWrite", { todos: [{ content: "x" }] })).toContain("todos");
    expect(describeToolTarget("Bash", null)).toBe("Bash");
    expect(describeToolTarget("Bash", {})).toBe("Bash");
  });
});

describe("buildToolDecisionEvent", () => {
  it("builds a success decision in the tool.invocation shape", () => {
    const event = buildToolDecisionEvent("agent-1", {
      toolUseId: "toolu_9",
      tool: "Read",
      target: "/a.txt",
      result: "ok",
      success: true,
      durationMs: 12,
    });
    expect(event.eventType).toBe("tool.decision");
    const payload = event.payload as Record<string, unknown>;
    expect(payload.tool).toBe("Read");
    expect(payload.action).toBe("Read");
    expect(payload.tool_use_id).toBe("toolu_9");
    expect(payload.decision).toBe("allow");
    expect(payload.success).toBe(true);
    expect(payload.durationMs).toBe(12);
  });

  it("builds a failure decision with the error", () => {
    const event = buildToolDecisionEvent("agent-1", {
      toolUseId: "toolu_9",
      tool: "Bash",
      target: "false",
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

describe("AagateHookState", () => {
  it("PreToolUse emits tool.invocation with tool_use_id and records the call", async () => {
    const { state, sink } = await registeredState();
    const out = state.onPreToolUse(preToolUse());
    expect(out).toEqual({ continue: true });
    await state.flush();
    expect(sink.events).toHaveLength(1);
    const [event] = sink.events;
    expect(event.eventType).toBe("tool.invocation");
    const payload = event.payload as Record<string, unknown>;
    expect(payload.tool).toBe("Read");
    expect(payload.target).toBe("/tmp/work/a.txt");
    expect(payload.agentId).toBe("agent-test-1");
    expect(state.pending.get("toolu_1")?.tool).toBe("Read");
  });

  it("PostToolUse emits tool.decision joined to the same call by tool_use_id", async () => {
    const { state, sink } = await registeredState();
    state.onPreToolUse(preToolUse());
    state.onPostToolUse(postToolUse());
    await state.flush();
    expect(sink.events).toHaveLength(2);
    const [invocation, decision] = sink.events;
    expect(invocation.eventType).toBe("tool.invocation");
    expect(decision.eventType).toBe("tool.decision");
    const payload = decision.payload as Record<string, unknown>;
    expect(payload.tool_use_id).toBe("toolu_1");
    expect(payload.tool).toBe("Read");
    expect(payload.target).toBe("/tmp/work/a.txt");
    expect(payload.success).toBe(true);
    expect(payload.result).toBe("ok");
    expect(payload.durationMs).toBe(42);
    expect(state.pending.has("toolu_1")).toBe(false);
  });

  it("PostToolUseFailure emits tool.decision with the failure", async () => {
    const { state, sink } = await registeredState();
    state.onPreToolUse(preToolUse("Bash", { command: "false" }));
    const out = state.onPostToolUseFailure(postToolUseFailure());
    expect(out).toEqual({ continue: true });
    await state.flush();
    expect(sink.events).toHaveLength(2);
    const [, decision] = sink.events;
    expect(decision.eventType).toBe("tool.decision");
    const payload = decision.payload as Record<string, unknown>;
    expect(payload.tool_use_id).toBe("toolu_1");
    expect(payload.tool).toBe("Bash");
    expect(payload.success).toBe(false);
    expect(payload.error).toBe("Bash exited with code 1");
    expect(payload.result).toBe("error: Bash exited with code 1");
    expect(state.pending.has("toolu_1")).toBe(false);
  });

  it("PostToolUse without a prior PreToolUse still emits a decision", async () => {
    const { state, sink } = await registeredState();
    state.onPostToolUse(postToolUse());
    await state.flush();
    expect(sink.events).toHaveLength(1);
    expect(sink.events[0].eventType).toBe("tool.decision");
  });

  it("reports mcp__server__tool names verbatim", async () => {
    const { state, sink } = await registeredState();
    const mcpTool = "mcp__github__search_repositories";
    state.onPreToolUse(preToolUse(mcpTool, { query: "aagate" }));
    state.onPostToolUse({
      ...postToolUse(),
      tool_name: mcpTool,
      tool_input: { query: "aagate" },
    });
    await state.flush();
    expect(sink.events).toHaveLength(2);
    for (const event of sink.events) {
      expect((event.payload as Record<string, unknown>).tool).toBe(mcpTool);
    }
  });

  it("SessionStart registers once per session_id", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const state = new AagateHookState({
      baseUrl: "http://localhost:9002",
      sink,
      onError: (message) => errors.push(message),
    });
    state.onSessionStart(sessionStart("session-1"));
    state.onSessionStart(sessionStart("session-1"));
    await state.flush();
    expect(sink.registrations).toHaveLength(1);
    state.onSessionStart(sessionStart("session-2"));
    await state.flush();
    expect(sink.registrations).toHaveLength(2);
    expect(state.agentId).toBe("agent-test-2");
  });

  it("SessionEnd emits a final heartbeat and Stop emits a turn heartbeat", async () => {
    const { state, sink } = await registeredState();
    state.onStop();
    expect(state.onSessionEnd(sessionEnd("logout"))).toEqual({ continue: true });
    await state.flush();
    expect(sink.events).toHaveLength(2);
    for (const event of sink.events) {
      expect(event.eventType).toBe("agent.heartbeat");
    }
    const messages = sink.events.map(
      (event) => (event.payload as Record<string, unknown>).message,
    );
    expect(messages).toEqual(["Turn complete.", "Session ended: logout."]);
  });

  it("a telemetry POST failure never throws out of a hook", async () => {
    const sink = new FakeSink();
    sink.sendFailures = 10;
    const onError = vi.fn();
    const state = new AagateHookState({ baseUrl: "http://localhost:9002", sink, onError });
    state.onSessionStart(sessionStart());
    await state.flush();
    expect(() => state.onPreToolUse(preToolUse())).not.toThrow();
    expect(state.onPreToolUse(preToolUse())).toEqual({ continue: true });
    expect(() => state.onPostToolUseFailure(postToolUseFailure())).not.toThrow();
    await state.flush();
    expect(sink.events).toHaveLength(0);
    expect(onError).toHaveBeenCalled();
  });

  it("a registration failure drops events but hooks still resolve", async () => {
    const sink = new FakeSink();
    sink.registerFailures = 1;
    const onError = vi.fn();
    const state = new AagateHookState({ baseUrl: "http://localhost:9002", sink, onError });
    state.onSessionStart(sessionStart());
    state.onPreToolUse(preToolUse());
    await state.flush();
    expect(sink.events).toHaveLength(0);
    expect(onError).toHaveBeenCalled();
    expect(state.agentId).toBeUndefined();
  });
});

describe("aagateHooks", () => {
  it("returns one HookMatcher('*') per event", () => {
    const { hooks } = aagateHooks({ baseUrl: "http://localhost:9002" });
    for (const event of [
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "SessionStart",
      "SessionEnd",
      "Stop",
    ] as const) {
      expect(hooks[event]).toHaveLength(1);
      expect(hooks[event]?.[0].matcher).toBe("*");
      expect(hooks[event]?.[0].hooks).toHaveLength(1);
    }
  });
});

describe("mergeCliEnv", () => {
  it("keeps the parent environment and lets extras override", () => {
    const merged = mergeCliEnv({ PATH: "/custom/bin", AAGATE_EXTRA: "1" });
    expect(merged.PATH).toBe("/custom/bin");
    expect(merged.AAGATE_EXTRA).toBe("1");
    expect(merged.HOME).toBe(process.env.HOME);
  });
});
