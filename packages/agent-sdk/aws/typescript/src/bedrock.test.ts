/**
 * Unit tests for the Bedrock tracer. Offline, no AWS account: the
 * trace stream is a recorded/fake `invoke_agent` completion stream
 * shaped exactly per the `@aws-sdk/client-bedrock-agent-runtime`
 * 3.1179.0 types (verified 2026-11-28 against the installed
 * package).
 */
import { describe, expect, it } from "vitest";

import type { ResponseStream, TracePart } from "@aws-sdk/client-bedrock-agent-runtime";

import {
  AagateBedrockTracer,
  describeInvocation,
  describeObservation,
} from "./bedrock.ts";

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

function tracePart(trace: Record<string, unknown>): { trace: TracePart } {
  return {
    trace: {
      agentId: "AGENT123",
      agentAliasId: "TSTALIASID",
      agentVersion: "DRAFT",
      sessionId: "session-1",
      trace: trace as never,
    },
  };
}

function orchestration(
  invocation?: Record<string, unknown>,
  observation?: Record<string, unknown>,
  rationale?: string,
): Record<string, unknown> {
  const inner: Record<string, unknown> = {};
  if (invocation !== undefined) inner.invocationInput = invocation;
  if (observation !== undefined) inner.observation = observation;
  if (rationale !== undefined) {
    inner.rationale = { text: rationale, traceId: "trace-r" };
  }
  return { orchestrationTrace: inner };
}

function actionGroupInvocation(
  traceId = "trace-1",
  parameters: { name?: string; type?: string; value?: string }[] = [
    { name: "city", type: "string", value: "Paris" },
  ],
): Record<string, unknown> {
  return {
    actionGroupInvocationInput: {
      actionGroupName: "WeatherActions",
      function: "getWeather",
      apiPath: "/weather",
      verb: "GET",
      parameters,
    },
    traceId,
  };
}

function actionGroupObservation(
  text = "sunny in Paris",
  traceId = "trace-1",
): Record<string, unknown> {
  return { actionGroupInvocationOutput: { text }, traceId };
}

function kbInvocation(
  query = "rain in Paris",
  kbId = "KB123",
  traceId = "trace-2",
): Record<string, unknown> {
  return {
    knowledgeBaseLookupInput: { knowledgeBaseId: kbId, text: query },
    traceId,
  };
}

function kbObservation(traceId = "trace-2"): Record<string, unknown> {
  return {
    knowledgeBaseLookupOutput: {
      retrievedReferences: [
        { content: { text: "Paris averages 12 rainy days in March." } },
        { content: { text: "Umbrellas advised." } },
      ],
    },
    traceId,
  };
}

function fakeStream(): ResponseStream[] {
  return [
    { chunk: { bytes: new TextEncoder().encode("The weather in Paris is ") } },
    tracePart(orchestration(actionGroupInvocation())),
    tracePart(orchestration(undefined, actionGroupObservation())),
    tracePart(orchestration(kbInvocation())),
    tracePart(orchestration(undefined, kbObservation())),
    tracePart(
      orchestration(undefined, {
        finalResponse: { text: "Sunny in Paris." },
        traceId: "trace-3",
      }),
    ),
    { chunk: { bytes: new TextEncoder().encode("sunny.") } },
  ] as ResponseStream[];
}

function makeTracer(sink: FakeSink, options: Record<string, unknown> = {}) {
  const errors: string[] = [];
  const tracer = new AagateBedrockTracer({
    baseUrl: "http://localhost:9002",
    agentId: "AGENT123",
    agentAliasId: "TSTALIASID",
    sink,
    onError: (message) => errors.push(message),
    heartbeatIntervalMs: 3_600_000,
    ...options,
  });
  return { tracer, errors };
}

async function collectText(
  tracer: AagateBedrockTracer,
  stream: ResponseStream[],
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const event of tracer.wrapCompletion(
    (async function* () {
      yield* stream;
    })(),
  )) {
    if (event.chunk?.bytes) text += decoder.decode(event.chunk.bytes);
  }
  return text;
}

describe("describeInvocation / describeObservation", () => {
  it("names an action-group call <group>.<function> with the first param as target", () => {
    const { tool, target, extra } = describeInvocation(
      actionGroupInvocation() as never,
    );
    expect(tool).toBe("WeatherActions.getWeather");
    expect(target).toBe("Paris");
    expect(extra).toEqual({});
  });

  it("names a knowledge-base lookup with the query as target", () => {
    const { tool, target, extra } = describeInvocation(kbInvocation() as never);
    expect(tool).toBe("knowledge-base-lookup");
    expect(target).toBe("rain in Paris");
    expect(extra).toEqual({ knowledgeBaseId: "KB123" });
  });

  it("names a code-interpreter call with the first code line as target", () => {
    const { tool, target } = describeInvocation({
      codeInterpreterInvocationInput: { code: "print(2 + 2)\nprint('done')" },
      traceId: "trace-9",
    } as never);
    expect(tool).toBe("code-interpreter");
    expect(target).toBe("print(2 + 2)");
  });

  it("names a collaborator call with the collaborator name", () => {
    const { tool, target } = describeInvocation({
      agentCollaboratorInvocationInput: {
        agentCollaboratorName: "BookingAgent",
        input: { text: "book a flight to Paris" },
      },
      traceId: "trace-9",
    } as never);
    expect(tool).toBe("collaborator/BookingAgent");
    expect(target).toBe("book a flight to Paris");
  });

  it("summarizes a knowledge-base observation by reference count", () => {
    const { tool, result, success } = describeObservation(kbObservation() as never);
    expect(tool).toBe("knowledge-base-lookup");
    expect(result).toContain("retrieved 2 references");
    expect(result).toContain("12 rainy days");
    expect(success).toBe(true);
  });

  it("marks a code-interpreter error as a failed observation", () => {
    const { success, error } = describeObservation({
      codeInterpreterInvocationOutput: {
        executionError: "NameError: x is not defined",
      },
      traceId: "trace-9",
    } as never);
    expect(success).toBe(false);
    expect(error).toBe("NameError: x is not defined");
  });
});

describe("AagateBedrockTracer", () => {
  it("reports both tool calls from a full stream", async () => {
    const sink = new FakeSink();
    const { tracer, errors } = makeTracer(sink);
    const text = await collectText(tracer, fakeStream());
    expect(text).toBe("The weather in Paris is sunny.");
    expect(errors).toEqual([]);
    // The SDK's TracePart type has no agentName member, so a live run
    // registers under bedrock-agent-<agentId>.
    expect(sink.registrations).toEqual([
      { name: "bedrock-agent-AGENT123", model: "unknown", version: "DRAFT" },
    ]);
    const kinds = sink.events.map((event) => event.eventType);
    expect(kinds.filter((kind) => kind === "agent.heartbeat")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "tool.invocation")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "tool.decision")).toHaveLength(2);

    const invocation = sink.events.find(
      (event) =>
        event.eventType === "tool.invocation" &&
        event.payload.tool === "WeatherActions.getWeather",
    );
    const decision = sink.events.find(
      (event) =>
        event.eventType === "tool.decision" &&
        event.payload.tool === "WeatherActions.getWeather",
    );
    expect(invocation?.payload.target).toBe("Paris");
    // The join key lives on the decision (same rule as the GCP
    // adapter: the core tool.invocation builder carries no id).
    expect(decision?.payload.function_call_id).toBe("trace-1");
    expect(decision?.payload.result).toBe("sunny in Paris");
    expect(decision?.payload.success).toBe(true);
    expect(decision?.payload.decision).toBe("allow");
    expect(decision?.payload.durationMs).toBeDefined();

    const kbDecision = sink.events.find(
      (event) =>
        event.eventType === "tool.decision" &&
        event.payload.tool === "knowledge-base-lookup",
    );
    expect(kbDecision?.payload.function_call_id).toBe("trace-2");
    expect(String(kbDecision?.payload.result)).toContain("retrieved 2 references");
    expect(kbDecision?.payload.knowledgeBaseId).toBe("KB123");
    // The final response is the agent's answer, not a tool call.
    expect(JSON.stringify(sink.events)).not.toContain("finalResponse");
  });

  it("registers under the configured name when one is passed", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink, { name: "WeatherAgent" });
    await collectText(tracer, fakeStream());
    expect(sink.registrations[0]?.name).toBe("WeatherAgent");
  });

  it("yields stream events unchanged", async () => {
    const sink = new FakeSink();
    const { tracer, errors } = makeTracer(sink);
    const stream = fakeStream();
    const seen: ResponseStream[] = [];
    for await (const event of tracer.wrapCompletion(
      (async function* () {
        yield* stream;
      })(),
    )) {
      seen.push(event);
    }
    expect(seen).toEqual(stream);
    expect(errors).toEqual([]);
  });

  it("still reports an observation whose invocation was missed", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    await collectText(tracer, [
      tracePart(orchestration(undefined, actionGroupObservation())),
    ] as ResponseStream[]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.tool).toBe("action-group");
    expect(decisions[0]?.payload.function_call_id).toBe("trace-1");
  });

  it("falls back to the most recent pending call without a traceId", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    const invocation = actionGroupInvocation();
    delete (invocation as Record<string, unknown>).traceId;
    const observation = actionGroupObservation();
    delete (observation as Record<string, unknown>).traceId;
    await collectText(tracer, [
      tracePart(orchestration(invocation)),
      tracePart(orchestration(undefined, observation)),
    ] as ResponseStream[]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.tool).toBe("WeatherActions.getWeather");
    expect(decisions[0]?.payload.result).toBe("sunny in Paris");
  });

  it("reports a failure trace with a pending call as a failed decision", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    await collectText(tracer, [
      tracePart(orchestration(actionGroupInvocation())),
      tracePart({
        failureTrace: {
          failureReason: "Lambda timed out",
          failureCode: 400,
          traceId: "trace-1",
        },
      }),
    ] as ResponseStream[]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.success).toBe(false);
    expect(decisions[0]?.payload.error).toBe("Lambda timed out");
  });

  it("reports a failure trace with no pending call as an anomaly", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    await collectText(tracer, [
      tracePart({
        failureTrace: { failureReason: "agent step failed", traceId: "trace-9" },
      }),
    ] as ResponseStream[]);
    const anomalies = sink.events.filter(
      (event) => event.eventType === "agent.anomaly.detected",
    );
    expect(anomalies).toHaveLength(1);
    expect(String(anomalies[0]?.payload.message)).toContain("agent step failed");
  });

  it("reports a guardrail intervention as a policy violation", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    await collectText(tracer, [
      tracePart({ guardrailTrace: { action: "INTERVENED", traceId: "trace-9" } }),
      tracePart({ guardrailTrace: { action: "NONE", traceId: "trace-10" } }),
    ] as ResponseStream[]);
    const violations = sink.events.filter(
      (event) => event.eventType === "policy.violation",
    );
    expect(violations).toHaveLength(1);
  });

  it("ignores rationale and pre/post-processing traces", async () => {
    const sink = new FakeSink();
    const { tracer, errors } = makeTracer(sink);
    await collectText(tracer, [
      tracePart(orchestration(undefined, undefined, "I will check the weather")),
      tracePart({ preProcessingTrace: { modelInvocationInput: { traceId: "trace-0" } } }),
      tracePart({ postProcessingTrace: { modelInvocationInput: { traceId: "trace-8" } } }),
    ] as ResponseStream[]);
    expect(sink.events.map((event) => event.eventType)).toEqual([
      "agent.heartbeat",
      "agent.heartbeat",
    ]);
    expect(errors).toEqual([]);
  });

  it("never throws on malformed events", async () => {
    const sink = new FakeSink();
    const { tracer, errors } = makeTracer(sink);
    const events = [
      {},
      { trace: null },
      { trace: { trace: null } },
      { trace: { trace: { orchestrationTrace: { invocationInput: null } } } },
      { trace: { trace: { orchestrationTrace: { observation: { foo: 1 } } } } },
      "not-an-object",
    ] as unknown as ResponseStream[];
    await collectText(tracer, events);
    expect(errors).toEqual([]);
  });

  it("never throws when telemetry fails", async () => {
    const sink = new FakeSink();
    sink.registerFailures = 1;
    sink.sendFailures = 100;
    const { tracer, errors } = makeTracer(sink);
    await collectText(tracer, fakeStream());
    // Registration failed, so events are dropped with a log — but the
    // stream still yields every event and nothing throws.
    expect(sink.events).toEqual([]);
    expect(errors.some((message) => message.includes("registration failed"))).toBe(true);
  });

  it("reports a collaborator call", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    await collectText(tracer, [
      tracePart(
        orchestration({
          agentCollaboratorInvocationInput: {
            agentCollaboratorName: "BookingAgent",
            input: { text: "book a flight to Paris" },
          },
          traceId: "trace-5",
        }),
      ),
      tracePart(
        orchestration(undefined, {
          agentCollaboratorInvocationOutput: {
            agentCollaboratorName: "BookingAgent",
            output: { text: "Flight booked." },
          },
          traceId: "trace-5",
        }),
      ),
    ] as ResponseStream[]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.tool).toBe("collaborator/BookingAgent");
    expect(decisions[0]?.payload.result).toBe("Flight booked.");
  });

  it("reports a code-interpreter error as a failed decision", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink);
    await collectText(tracer, [
      tracePart(
        orchestration({
          codeInterpreterInvocationInput: { code: "x = 1/0" },
          traceId: "trace-6",
        }),
      ),
      tracePart(
        orchestration(undefined, {
          codeInterpreterInvocationOutput: { executionError: "ZeroDivisionError" },
          traceId: "trace-6",
        }),
      ),
    ] as ResponseStream[]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.success).toBe(false);
    expect(decisions[0]?.payload.error).toBe("ZeroDivisionError");
  });

  it("sends a periodic heartbeat while a run is active", async () => {
    const sink = new FakeSink();
    const { tracer } = makeTracer(sink, { heartbeatIntervalMs: 50 });
    tracer.processEvent(
      tracePart(orchestration(actionGroupInvocation())) as ResponseStream,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    await tracer.finish();
    const messages = sink.events
      .filter((event) => event.eventType === "agent.heartbeat")
      .map((event) => event.payload.message);
    expect(messages).toContain("Run started.");
    expect(messages).toContain("Run active.");
    expect(messages).toContain("Run finished.");
  });
});
