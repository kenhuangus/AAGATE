/**
 * Real-wiring test: a real ADK InMemoryRunner + stub model drives the
 * AAGATE callbacks end to end. Offline, no GCP account, no model API
 * key: the stub model returns scripted responses and the sink records
 * events.
 *
 * The ADK import is dynamic and the suite skips when `@google/adk`
 * is not installed, so a fresh clone without adapter-local
 * node_modules still passes the root suite.
 */
import { describe, expect, it } from "vitest";

import { aagateCallbacks } from "./callbacks.ts";

let adk: typeof import("@google/adk") | null = null;
try {
  adk = await import("@google/adk");
} catch {
  adk = null;
}

const describeReal = adk === null ? describe.skip : describe;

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

describeReal("real ADK wiring", () => {
  it("reports a tool call through a real Runner + stub model", async () => {
    const { LlmAgent, InMemoryRunner, FunctionTool, BaseLlm } = adk!;
    const { z } = await import("zod");

    type StubLlmResponse = import("@google/adk").LlmResponse;
    type StubLlmRequest = import("@google/adk").LlmRequest;
    type StubConnection = import("@google/adk").BaseLlmConnection;

    class StubModel extends BaseLlm {
      private index = 0;
      constructor(private readonly steps: StubLlmResponse[]) {
        super({ model: "stub-model" });
      }

      async *generateContentAsync(
        _request: StubLlmRequest,
        _stream?: boolean,
      ): AsyncGenerator<StubLlmResponse, void> {
        yield this.steps[Math.min(this.index, this.steps.length - 1)];
        this.index += 1;
      }

      connect(): Promise<StubConnection> {
        throw new Error("stub model has no live connection");
      }
    }

    const sink = new FakeSink();
    const errors: string[] = [];
    const { callbacks, state } = aagateCallbacks({
      baseUrl: "http://localhost:9002",
      name: "WeatherAgent",
      model: "stub-model",
      sink,
      onError: (message) => errors.push(message),
    });
    const agent = new LlmAgent({
      name: "WeatherAgent",
      model: new StubModel([
        {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "get_weather",
                  args: { city: "Paris" },
                  id: "call_1",
                },
              },
            ],
          },
        },
        {
          content: {
            role: "model",
            parts: [{ text: "Sunny in Paris." }],
          },
        },
      ]),
      tools: [
        new FunctionTool({
          name: "get_weather",
          description: "Returns the current weather for a city.",
          parameters: z.object({
            city: z.string().describe('City name, e.g. "Paris".'),
          }),
          execute: async ({ city }: { city: string }) => `sunny in ${city}`,
        }),
      ],
      ...callbacks,
    });
    const runner = new InMemoryRunner({ agent });
    const events: unknown[] = [];
    for await (const event of runner.runEphemeral({
      userId: "user-1",
      newMessage: { role: "user", parts: [{ text: "Weather in Paris?" }] },
    })) {
      events.push(event);
    }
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
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it("reports a failed tool call through afterTool's error response", async () => {
    const { LlmAgent, InMemoryRunner, FunctionTool, BaseLlm } = adk!;
    const { z } = await import("zod");

    type StubLlmResponse = import("@google/adk").LlmResponse;
    type StubLlmRequest = import("@google/adk").LlmRequest;
    type StubConnection = import("@google/adk").BaseLlmConnection;

    class StubModel extends BaseLlm {
      private index = 0;
      constructor(private readonly steps: StubLlmResponse[]) {
        super({ model: "stub-model" });
      }

      async *generateContentAsync(
        _request: StubLlmRequest,
        _stream?: boolean,
      ): AsyncGenerator<StubLlmResponse, void> {
        yield this.steps[Math.min(this.index, this.steps.length - 1)];
        this.index += 1;
      }

      connect(): Promise<StubConnection> {
        throw new Error("stub model has no live connection");
      }
    }

    const sink = new FakeSink();
    const errors: string[] = [];
    const { callbacks, state } = aagateCallbacks({
      baseUrl: "http://localhost:9002",
      name: "WeatherAgent",
      model: "stub-model",
      sink,
      onError: (message) => errors.push(message),
    });
    const agent = new LlmAgent({
      name: "WeatherAgent",
      model: new StubModel([
        {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "fail_tool",
                  args: { city: "Paris" },
                  id: "call_2",
                },
              },
            ],
          },
        },
        {
          content: {
            role: "model",
            parts: [{ text: "The tool failed." }],
          },
        },
      ]),
      tools: [
        new FunctionTool({
          name: "fail_tool",
          description: "A tool that always fails.",
          parameters: z.object({
            city: z.string().describe('City name, e.g. "Paris".'),
          }),
          execute: async () => {
            throw new Error("weather service down");
          },
        }),
      ],
      ...callbacks,
    });
    const runner = new InMemoryRunner({ agent });
    for await (const _event of runner.runEphemeral({
      userId: "user-1",
      newMessage: { role: "user", parts: [{ text: "Weather in Paris?" }] },
    })) {
      // Drain the run; the tool error is a normal function response here.
    }
    await state.flush();

    expect(errors).toEqual([]);
    const decisions = sink.events.filter(
      (event) => event.eventType === "tool.decision",
    );
    expect(decisions).toHaveLength(1);
    const payload = decisions[0]?.payload;
    expect(payload?.function_call_id).toBe("call_2");
    expect(payload?.success).toBe(false);
    // ADK prefixes the thrown message: "Error in tool 'fail_tool': ...".
    expect(payload?.error).toContain("weather service down");
  });
});
