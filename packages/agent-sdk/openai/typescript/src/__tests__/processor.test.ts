/**
 * Tests for the OpenAI Agents SDK adapter. All offline, no API key:
 * - Pure span mapping is tested with plain span-data objects.
 * - The processor is tested with a recording sink and fabricated spans.
 * - End-to-end behaviour is tested with a real `Runner` + `ScriptedModel`
 *   from `@openai/agents/testing` (no model call ever leaves the process).
 *
 * NOTE: the platform SDK disables tracing when `NODE_ENV=test`, so the
 * integration tests call `setTracingDisabled(false)` first and restore
 * the disabled state afterwards.
 */

import {
  Agent,
  createResponseSpan,
  dispatchSpan,
  handoff,
  Runner,
  setTraceProcessors,
  setTracingDisabled,
  tool,
  withTrace,
  type Span,
  type SpanData,
} from "@openai/agents";
import {
  assistantMessage,
  functionCall,
  modelResponse,
  ScriptedModel,
} from "@openai/agents/testing";
import { describe, expect, it, afterEach } from "vitest";
import { z } from "zod";
import {
  buildToolDecisionEvent,
  eventsForSpanEnd,
  eventsForSpanStart,
  type SpanDataLike,
} from "../mapping.ts";
import {
  AagateTracingProcessor,
  type TelemetrySink,
} from "../processor.ts";
import type {
  RegisterInput,
  RegistrationResult,
  TelemetryEventInput,
} from "../../../../typescript/src/index.ts";

const AGENT_ID = "test-agent-1";

class RecordingSink implements TelemetrySink {
  registers: RegisterInput[] = [];
  events: TelemetryEventInput[] = [];

  async register(input: RegisterInput): Promise<RegistrationResult> {
    this.registers.push(input);
    return {
      agentId: AGENT_ID,
      dashboardUrl: `http://localhost:9002/agent/${AGENT_ID}`,
      did: "did:test",
      spiffeId: "spiffe://test/agent",
    };
  }

  async sendTelemetry(agentId: string, event: TelemetryEventInput): Promise<void> {
    void agentId;
    this.events.push(event);
  }

  ofType(eventType: string): TelemetryEventInput[] {
    return this.events.filter((e) => e.eventType === eventType);
  }
}

function fakeSpan(
  data: SpanDataLike,
  error: { message: string } | null = null,
): Span<SpanData> {
  return { spanData: data, error } as unknown as Span<SpanData>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  setTraceProcessors([]);
  setTracingDisabled(true);
});

describe("pure span mapping", () => {
  it("maps a function span start to tool.invocation and end to tool.decision", () => {
    const start = eventsForSpanStart(AGENT_ID, {
      type: "function",
      name: "get_weather",
      input: '{"city":"Paris"}',
      output: "",
    });
    expect(start).toHaveLength(1);
    expect(start[0]?.eventType).toBe("tool.invocation");
    expect(start[0]?.payload).toMatchObject({
      agentId: AGENT_ID,
      tool: "get_weather",
      target: '{"city":"Paris"}',
      result: "started",
    });

    const end = eventsForSpanEnd(
      AGENT_ID,
      { type: "function", name: "get_weather", input: '{"city":"Paris"}', output: "sunny" },
      null,
    );
    expect(end).toHaveLength(1);
    expect(end[0]?.eventType).toBe("tool.decision");
    expect(end[0]?.payload).toMatchObject({
      agentId: AGENT_ID,
      tool: "get_weather",
      result: "sunny",
      level: "INFO",
    });
  });

  it("maps a tool end carrying a span error to tool.decision with an error result", () => {
    const end = eventsForSpanEnd(
      AGENT_ID,
      { type: "function", name: "get_weather", input: '{"city":"Paris"}', output: "" },
      { message: "Error running tool" },
    );
    expect(end).toHaveLength(1);
    expect(end[0]?.eventType).toBe("tool.decision");
    expect(end[0]?.payload).toMatchObject({
      tool: "get_weather",
      result: "error: Error running tool",
      level: "ERROR",
    });
  });

  it("maps a handoff span end to a low-severity report event naming both agents", () => {
    const end = eventsForSpanEnd(
      AGENT_ID,
      { type: "handoff", from_agent: "Triage", to_agent: "Specialist" },
      null,
    );
    expect(end).toHaveLength(1);
    expect(end[0]?.eventType).toBe("agent.anomaly.detected");
    expect(end[0]?.payload).toMatchObject({
      severity: "Low",
      level: "INFO",
      message: "Handoff from Triage to Specialist.",
    });
  });

  it("maps hosted-tool items inside a response span to tool events by item type", () => {
    const end = eventsForSpanEnd(
      AGENT_ID,
      {
        type: "response",
        _response: {
          output: [
            {
              type: "web_search_call",
              id: "ws1",
              status: "completed",
              action: { type: "search", query: "cats" },
            },
            {
              type: "file_search_call",
              id: "fs1",
              status: "completed",
              queries: ["agent security"],
            },
            { type: "message", content: "not a tool call" },
          ],
        },
      },
      null,
    );
    expect(end.map((e) => e.eventType)).toEqual([
      "tool.invocation",
      "tool.decision",
      "tool.invocation",
      "tool.decision",
    ]);
    expect(end[0]?.payload).toMatchObject({ tool: "web_search_call", target: "cats" });
    expect(end[1]?.payload).toMatchObject({ tool: "web_search_call", result: "completed" });
    expect(end[2]?.payload).toMatchObject({ tool: "file_search_call", target: "agent security" });
  });

  it("ignores generation, turn and task spans", () => {
    for (const type of ["generation", "turn", "task", "agent"]) {
      expect(eventsForSpanStart(AGENT_ID, { type })).toEqual([]);
      expect(eventsForSpanEnd(AGENT_ID, { type }, null)).toEqual([]);
    }
  });

  it("builds a tool.decision event with an ERROR level for error results", () => {
    const event = buildToolDecisionEvent(AGENT_ID, {
      tool: "get_weather",
      target: "{}",
      result: "error: boom",
    });
    expect(event.eventType).toBe("tool.decision");
    expect(event.payload).toMatchObject({ level: "ERROR" });
  });
});

describe("AagateTracingProcessor with fabricated spans", () => {
  it("registers by name on agent start and dedupes repeat registrations", async () => {
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, {
      model: "gpt-4.1",
      version: "1.0.0",
      heartbeatIntervalMs: 60_000,
    });
    await processor.onSpanStart(
      fakeSpan({ type: "agent", name: "Researcher", tools: ["get_weather"] }),
    );
    await processor.onSpanStart(
      fakeSpan({ type: "agent", name: "Researcher", tools: ["get_weather"] }),
    );
    await processor.flush();
    expect(sink.registers).toHaveLength(1);
    expect(sink.registers[0]).toMatchObject({
      name: "Researcher",
      model: "gpt-4.1",
      version: "1.0.0",
      capabilities: ["get_weather"],
    });
    expect(processor.registeredAgentId("Researcher")).toBe(AGENT_ID);
    await processor.shutdown();
  });

  it("sends tool.invocation on function start and tool.decision on function end", async () => {
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, { heartbeatIntervalMs: 60_000 });
    await processor.onSpanStart(fakeSpan({ type: "agent", name: "Worker" }));
    await processor.onSpanStart(
      fakeSpan({ type: "function", name: "get_weather", input: '{"city":"Paris"}', output: "" }),
    );
    await processor.onSpanEnd(
      fakeSpan({ type: "function", name: "get_weather", input: '{"city":"Paris"}', output: "sunny" }),
    );
    await processor.onSpanEnd(fakeSpan({ type: "agent", name: "Worker" }));
    await processor.flush();
    expect(sink.ofType("tool.invocation")).toHaveLength(1);
    const decisions = sink.ofType("tool.decision");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload).toMatchObject({ tool: "get_weather", result: "sunny" });
    await processor.shutdown();
  });

  it("reports a handoff on handoff span end", async () => {
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, { heartbeatIntervalMs: 60_000 });
    await processor.onSpanStart(fakeSpan({ type: "agent", name: "Triage" }));
    await processor.onSpanEnd(
      fakeSpan({ type: "handoff", from_agent: "Triage", to_agent: "Specialist" }),
    );
    await processor.flush();
    const reports = sink.ofType("agent.anomaly.detected");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.payload).toMatchObject({
      message: "Handoff from Triage to Specialist.",
    });
    await processor.shutdown();
  });

  it("synthesizes a heartbeat while a run is active and stops it after agent end", async () => {
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, { heartbeatIntervalMs: 25 });
    await processor.onSpanStart(fakeSpan({ type: "agent", name: "Worker" }));
    await sleep(90);
    const during = sink.ofType("agent.heartbeat").length;
    expect(during).toBeGreaterThanOrEqual(1);
    await processor.onSpanEnd(fakeSpan({ type: "agent", name: "Worker" }));
    await processor.flush();
    await sleep(90);
    expect(sink.ofType("agent.heartbeat")).toHaveLength(during);
    await processor.shutdown();
  });

  it("never throws when the sink fails", async () => {
    const failing: TelemetrySink = {
      register: async () => {
        throw new Error("dashboard down");
      },
      sendTelemetry: async () => {
        throw new Error("dashboard down");
      },
    };
    const errors: unknown[] = [];
    const processor = new AagateTracingProcessor(failing, {
      heartbeatIntervalMs: 60_000,
      onError: (error) => {
        errors.push(error);
      },
    });
    await expect(
      processor.onSpanStart(fakeSpan({ type: "agent", name: "Worker" })),
    ).resolves.toBeUndefined();
    await expect(
      processor.onSpanEnd(
        fakeSpan({ type: "function", name: "get_weather", input: "{}", output: "" }),
      ),
    ).resolves.toBeUndefined();
    await processor.flush();
    expect(errors.length).toBeGreaterThan(0);
    await processor.shutdown();
  });
});

describe("end to end with Runner + ScriptedModel (offline)", () => {
  it("reports a function tool start/end around a real run", async () => {
    setTracingDisabled(false);
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, {
      model: "gpt-4.1",
      version: "1.0.0",
      heartbeatIntervalMs: 60_000,
    });
    setTraceProcessors([processor]);

    const getWeather = tool({
      name: "get_weather",
      description: "get weather",
      parameters: z.object({ city: z.string() }),
      execute: async ({ city }) => `sunny in ${city}`,
    });
    const agent = new Agent({
      name: "RunnerAgent",
      model: new ScriptedModel([
        modelResponse([functionCall("get_weather", { city: "Paris" }, { callId: "c1" })]),
        modelResponse([assistantMessage("done")]),
      ]),
      tools: [getWeather],
    });
    const result = await new Runner().run(agent, "hi");
    await processor.flush();
    expect(result.finalOutput).toBe("done");
    expect(sink.registers).toHaveLength(1);
    expect(sink.registers[0]).toMatchObject({ name: "RunnerAgent", model: "gpt-4.1" });
    expect(sink.ofType("tool.invocation")).toHaveLength(1);
    expect(sink.ofType("tool.decision")).toHaveLength(1);
    expect(sink.ofType("tool.decision")[0]?.payload).toMatchObject({
      tool: "get_weather",
      result: "sunny in Paris",
    });
    await processor.shutdown();
  });

  it("reports a handoff around a real run", async () => {
    setTracingDisabled(false);
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, { heartbeatIntervalMs: 60_000 });
    setTraceProcessors([processor]);

    const specialist = new Agent({
      name: "Specialist",
      model: new ScriptedModel([modelResponse([assistantMessage("specialist done")])]),
    });
    const triage = new Agent({
      name: "Triage",
      model: new ScriptedModel([
        modelResponse([functionCall("transfer_to_Specialist", {}, { callId: "h1" })]),
      ]),
      handoffs: [handoff(specialist)],
    });
    const result = await new Runner().run(triage, "hi");
    await processor.flush();
    expect(result.finalOutput).toBe("specialist done");
    expect(sink.registers.map((r) => r.name).sort()).toEqual(["Specialist", "Triage"]);
    const reports = sink.ofType("agent.anomaly.detected");
    expect(reports).toHaveLength(1);
    expect(reports[0]?.payload).toMatchObject({
      message: "Handoff from Triage to Specialist.",
    });
    await processor.shutdown();
  });

  it("reports a hosted-tool call from a real response span", async () => {
    setTracingDisabled(false);
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, { heartbeatIntervalMs: 60_000 });
    setTraceProcessors([processor]);

    // ScriptedModel runs never emit response spans (model tracing is done
    // by the model implementation), so dispatch a real response span the
    // way a Responses-API model call would produce one. NOTE:
    // `createResponseSpan` in @openai/agents 0.22.0 discards its options
    // (`options = {}` in agents-core's createSpans), so the response
    // payload is attached to the span data object afterwards — the
    // `spanData` getter returns the span's internal object.
    await withTrace("hosted-tool-test", async () => {
      const span = createResponseSpan();
      (span.spanData as unknown as Record<string, unknown>)._response = {
        output: [
          {
            type: "web_search_call",
            id: "ws1",
            status: "completed",
            action: { type: "search", query: "cats" },
          },
        ],
      };
      await dispatchSpan(span);
    });
    await processor.flush();
    expect(sink.ofType("tool.invocation")).toHaveLength(1);
    expect(sink.ofType("tool.decision")).toHaveLength(1);
    expect(sink.ofType("tool.invocation")[0]?.payload).toMatchObject({
      tool: "web_search_call",
      target: "cats",
    });
    await processor.shutdown();
  });

  it("sends heartbeats while a slow run is active and stops after it ends", async () => {
    setTracingDisabled(false);
    const sink = new RecordingSink();
    const processor = new AagateTracingProcessor(sink, { heartbeatIntervalMs: 25 });
    setTraceProcessors([processor]);

    const slowTool = tool({
      name: "slow_lookup",
      description: "slow lookup",
      parameters: z.object({ q: z.string() }),
      execute: async () => {
        await sleep(120);
        return "ok";
      },
    });
    const agent = new Agent({
      name: "SlowAgent",
      model: new ScriptedModel([
        modelResponse([functionCall("slow_lookup", { q: "x" }, { callId: "c1" })]),
        modelResponse([assistantMessage("done")]),
      ]),
      tools: [slowTool],
    });
    const result = await new Runner().run(agent, "hi");
    expect(result.finalOutput).toBe("done");
    const during = sink.ofType("agent.heartbeat").length;
    expect(during).toBeGreaterThanOrEqual(1);
    await processor.flush();
    await processor.shutdown();
    await sleep(90);
    expect(sink.ofType("agent.heartbeat")).toHaveLength(during);
  });
});
