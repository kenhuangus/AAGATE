/**
 * Real-wiring tests: a real Strands `Agent` + stub model, and a real
 * `InvokeAgentCommand` sent through a fake client, drive the AWS
 * adapter end to end. Offline, no AWS account, no model API key.
 *
 * The SDK imports are dynamic and the suites skip when the packages
 * are not installed, so a fresh clone without adapter-local
 * node_modules still passes the root suite.
 */
import { describe, expect, it } from "vitest";

import { AagateBedrockTracer, runBedrockWithAagate } from "./bedrock.ts";
import { aagateHooks } from "./strands.ts";

let bedrockSdk: typeof import("@aws-sdk/client-bedrock-agent-runtime") | null = null;
try {
  bedrockSdk = await import("@aws-sdk/client-bedrock-agent-runtime");
} catch {
  bedrockSdk = null;
}

let strandsSdk: typeof import("@strands-agents/sdk") | null = null;
try {
  strandsSdk = await import("@strands-agents/sdk");
} catch {
  strandsSdk = null;
}

let zod: typeof import("zod") | null = null;
try {
  zod = await import("zod");
} catch {
  zod = null;
}

const describeBedrock = bedrockSdk === null ? describe.skip : describe;
const describeStrands =
  strandsSdk === null || zod === null ? describe.skip : describe;

class FakeSink {
  events: { eventType: string; payload: Record<string, unknown> }[] = [];
  registrations: string[] = [];

  async register(input: { name: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    this.registrations.push(input.name);
    return {
      agentId: "agent-real-1",
      dashboardUrl: "http://localhost:9002/agent/agent-real-1",
      did: "did:aagate:agent-real-1",
      spiffeId: "spiffe://aagate/agent-real-1",
    };
  }

  async sendTelemetryEvent(event: {
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    this.events.push(event);
  }
}

describeBedrock("real Bedrock wiring", () => {
  it("sends InvokeAgentCommand with enableTrace and reports the trace", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const seenCommands: unknown[] = [];
    const fakeCompletion = (async function* () {
      yield {
        trace: {
          agentId: "AGENT123",
          agentAliasId: "TSTALIASID",
          agentVersion: "DRAFT",
          sessionId: "session-1",
          trace: {
            orchestrationTrace: {
              invocationInput: {
                actionGroupInvocationInput: {
                  actionGroupName: "WeatherActions",
                  function: "getWeather",
                  parameters: [{ name: "city", type: "string", value: "Paris" }],
                },
                traceId: "trace-1",
              },
            },
          },
        },
      };
      yield {
        trace: {
          agentId: "AGENT123",
          agentAliasId: "TSTALIASID",
          agentVersion: "DRAFT",
          sessionId: "session-1",
          trace: {
            orchestrationTrace: {
              observation: {
                actionGroupInvocationOutput: { text: "sunny in Paris" },
                traceId: "trace-1",
              },
            },
          },
        },
      };
      yield { chunk: { bytes: new TextEncoder().encode("sunny.") } };
    })();
    const fakeClient = {
      async send(command: unknown) {
        seenCommands.push(command);
        return { completion: fakeCompletion, sessionId: "session-1" };
      },
    };

    const tracer = new AagateBedrockTracer({
      baseUrl: "http://localhost:9002",
      agentId: "AGENT123",
      agentAliasId: "TSTALIASID",
      sink,
      onError: (message) => errors.push(message),
      heartbeatIntervalMs: 3_600_000,
    });
    const decoder = new TextDecoder();
    let text = "";
    for await (const event of runBedrockWithAagate(
      fakeClient as never,
      "AGENT123",
      "TSTALIASID",
      "session-1",
      "What is the weather in Paris?",
      "http://localhost:9002",
      { tracer },
    )) {
      if (event.chunk?.bytes) text += decoder.decode(event.chunk.bytes);
    }

    expect(text).toBe("sunny.");
    expect(errors).toEqual([]);
    // The adapter built a real InvokeAgentCommand with tracing on.
    expect(seenCommands).toHaveLength(1);
    const command = seenCommands[0] as { input: Record<string, unknown> };
    expect(command.input.agentId).toBe("AGENT123");
    expect(command.input.enableTrace).toBe(true);
    expect(sink.registrations).toEqual(["bedrock-agent-AGENT123"]);
    const kinds = sink.events.map((event) => event.eventType);
    expect(kinds).toContain("agent.heartbeat");
    expect(kinds).toContain("tool.invocation");
    expect(kinds).toContain("tool.decision");
    const decision = sink.events.find(
      (event) => event.eventType === "tool.decision",
    );
    expect(decision?.payload.function_call_id).toBe("trace-1");
    expect(decision?.payload.result).toBe("sunny in Paris");
  });
});

describeStrands("real Strands wiring", () => {
  it("reports a tool call through a real Agent + stub model", async () => {
    const { Agent, Model, tool } = strandsSdk!;
    const { z } = zod!;

    type StubEvent = import("@strands-agents/sdk").ModelStreamEvent;

    class StubModel extends Model {
      private index = 0;
      private readonly steps: StubEvent[][];
      constructor(steps: StubEvent[][]) {
        super();
        this.steps = steps;
      }

      updateConfig(): void {}

      getConfig(): Record<string, unknown> {
        return {};
      }

      async *stream(): AsyncIterable<StubEvent> {
        const step = this.steps[Math.min(this.index, this.steps.length - 1)];
        this.index += 1;
        yield* step;
      }
    }

    const toolTurn: StubEvent[] = [
      { type: "modelMessageStartEvent", role: "assistant" },
      {
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: "get_weather", toolUseId: "call_1" },
      },
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: '{"city": "Paris"}' },
      },
      { type: "modelContentBlockStopEvent" },
      { type: "modelMessageStopEvent", stopReason: "toolUse" },
    ];
    const textTurn: StubEvent[] = [
      { type: "modelMessageStartEvent", role: "assistant" },
      { type: "modelContentBlockStartEvent" },
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "Sunny in Paris." },
      },
      { type: "modelContentBlockStopEvent" },
      { type: "modelMessageStopEvent", stopReason: "endTurn" },
    ];

    const sink = new FakeSink();
    const errors: string[] = [];
    const { state, attach } = aagateHooks({
      baseUrl: "http://localhost:9002",
      name: "WeatherAgent",
      model: "stub-model",
      sink,
      onError: (message) => errors.push(message),
      heartbeatIntervalMs: 3_600_000,
    });
    const agent = new Agent({
      name: "WeatherAgent",
      model: new StubModel([toolTurn, textTurn]),
      tools: [
        tool({
          name: "get_weather",
          description: "Returns the current weather for a city.",
          inputSchema: z.object({
            city: z.string().describe('City name, e.g. "Paris".'),
          }),
          callback: ({ city }: { city: string }) => `sunny in ${city}`,
        }),
      ],
      printer: false,
    });
    await attach(agent);
    const result = await agent.invoke("What is the weather in Paris?");
    await state.flush();

    expect(errors).toEqual([]);
    expect(sink.registrations).toEqual(["WeatherAgent"]);
    const kinds = sink.events.map((event) => event.eventType);
    expect(kinds).toContain("agent.heartbeat");
    expect(kinds).toContain("tool.invocation");
    expect(kinds).toContain("tool.decision");
    const invocation = sink.events.find(
      (event) => event.eventType === "tool.invocation",
    );
    const decision = sink.events.find(
      (event) => event.eventType === "tool.decision",
    );
    expect(invocation?.payload.tool).toBe("get_weather");
    expect(invocation?.payload.target).toBe("Paris");
    expect(decision?.payload.function_call_id).toBe("call_1");
    expect(decision?.payload.success).toBe(true);
    expect(String(decision?.payload.result)).toContain("sunny in Paris");
    expect(result.stopReason).toBe("endTurn");
  });

  it("reports a failed tool call through a real Agent + stub model", async () => {
    const { Agent, Model, tool } = strandsSdk!;
    const { z } = zod!;

    type StubEvent = import("@strands-agents/sdk").ModelStreamEvent;

    class StubModel extends Model {
      private index = 0;
      private readonly steps: StubEvent[][];
      constructor(steps: StubEvent[][]) {
        super();
        this.steps = steps;
      }

      updateConfig(): void {}

      getConfig(): Record<string, unknown> {
        return {};
      }

      async *stream(): AsyncIterable<StubEvent> {
        const step = this.steps[Math.min(this.index, this.steps.length - 1)];
        this.index += 1;
        yield* step;
      }
    }

    const toolTurn: StubEvent[] = [
      { type: "modelMessageStartEvent", role: "assistant" },
      {
        type: "modelContentBlockStartEvent",
        start: { type: "toolUseStart", name: "fail_tool", toolUseId: "call_2" },
      },
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "toolUseInputDelta", input: '{"city": "Paris"}' },
      },
      { type: "modelContentBlockStopEvent" },
      { type: "modelMessageStopEvent", stopReason: "toolUse" },
    ];
    const textTurn: StubEvent[] = [
      { type: "modelMessageStartEvent", role: "assistant" },
      { type: "modelContentBlockStartEvent" },
      {
        type: "modelContentBlockDeltaEvent",
        delta: { type: "textDelta", text: "The tool failed." },
      },
      { type: "modelContentBlockStopEvent" },
      { type: "modelMessageStopEvent", stopReason: "endTurn" },
    ];

    const sink = new FakeSink();
    const errors: string[] = [];
    const { state, attach } = aagateHooks({
      baseUrl: "http://localhost:9002",
      name: "WeatherAgent",
      model: "stub-model",
      sink,
      onError: (message) => errors.push(message),
      heartbeatIntervalMs: 3_600_000,
    });
    const agent = new Agent({
      name: "WeatherAgent",
      model: new StubModel([toolTurn, textTurn]),
      tools: [
        tool({
          name: "fail_tool",
          description: "A tool that always fails.",
          inputSchema: z.object({
            city: z.string().describe('City name, e.g. "Paris".'),
          }),
          callback: () => {
            throw new Error("weather service down");
          },
        }),
      ],
      printer: false,
    });
    await attach(agent);
    const result = await agent.invoke("What is the weather in Paris?");
    await state.flush();

    expect(errors).toEqual([]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.payload.function_call_id).toBe("call_2");
    expect(decisions[0]?.payload.success).toBe(false);
    expect(decisions[0]?.payload.error).toBe("weather service down");
    expect(result.stopReason).toBe("endTurn");
  });
});
