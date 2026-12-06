/**
 * Offline example: drive the AAGATE AWS adapter with fake inputs. No
 * AWS account, no model key, no AAGATE server — the sink just prints
 * the telemetry events the adapter would have POSTed.
 *
 * Run: npm run example:offline (from packages/agent-sdk/aws)
 */
import { AagateBedrockTracer } from "../src/index.ts";
import { AagateStrandsState } from "../src/index.ts";

type PrintEvent = { eventType: string; payload: Record<string, unknown> };

class PrintSink {
  register(input: { name: string; model?: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    console.log(
      `register(name=${JSON.stringify(input.name)}, model=${JSON.stringify(input.model)}) called`,
    );
    return Promise.resolve({
      agentId: "offline-demo-1",
      dashboardUrl: "http://localhost:9002/agent/offline-demo-1",
      did: "did:aagate:offline-demo-1",
      spiffeId: "spiffe://aagate/offline-demo-1",
    });
  }

  sendTelemetryEvent(event: PrintEvent): Promise<void> {
    console.log(JSON.stringify(event));
    return Promise.resolve();
  }
}

const tracePart = (trace: Record<string, unknown>) => ({
  trace: {
    agentId: "AGENT123",
    agentAliasId: "TSTALIASID",
    agentVersion: "DRAFT",
    sessionId: "session-1",
    trace,
  },
});

async function bedrockDemo(): Promise<void> {
  console.log("=== Bedrock Agents (recorded invoke_agent stream) ===");
  const tracer = new AagateBedrockTracer({
    baseUrl: "http://localhost:9002",
    agentId: "AGENT123",
    agentAliasId: "TSTALIASID",
    sink: new PrintSink(),
    heartbeatIntervalMs: 3_600_000,
  });
  const decoder = new TextDecoder();
  let text = "";
  const stream = (async function* () {
    yield { chunk: { bytes: new TextEncoder().encode("The weather in Paris is ") } };
    yield tracePart({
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
    });
    yield tracePart({
      orchestrationTrace: {
        observation: {
          actionGroupInvocationOutput: { text: "sunny in Paris" },
          traceId: "trace-1",
        },
      },
    });
    yield tracePart({
      orchestrationTrace: {
        invocationInput: {
          knowledgeBaseLookupInput: {
            knowledgeBaseId: "KB123",
            text: "rain in Paris",
          },
          traceId: "trace-2",
        },
      },
    });
    yield tracePart({
      orchestrationTrace: {
        observation: {
          knowledgeBaseLookupOutput: {
            retrievedReferences: [
              { content: { text: "Paris averages 12 rainy days in March." } },
            ],
          },
          traceId: "trace-2",
        },
      },
    });
    yield { chunk: { bytes: new TextEncoder().encode("sunny.") } };
  })();
  for await (const event of tracer.wrapCompletion(stream as never)) {
    if (event.chunk?.bytes) text += decoder.decode(event.chunk.bytes);
  }
  console.log(`\nAgent answer: ${text}`);
}

async function strandsDemo(): Promise<void> {
  console.log("\n=== Strands hooks (fake hook events) ===");
  const state = new AagateStrandsState({
    baseUrl: "http://localhost:9002",
    name: "WeatherAgent",
    sink: new PrintSink(),
    heartbeatIntervalMs: 3_600_000,
  });
  const agent = { name: "WeatherAgent" };
  const toolUse = (name: string, toolUseId: string, input: Record<string, unknown>) => ({
    name,
    toolUseId,
    input,
  });

  // Run start: registers the agent and sends a "Run started." heartbeat.
  state.onBeforeInvocation({ agent } as never);

  // A successful get_weather call: invocation joined to its decision
  // by toolUseId "call_1".
  state.onBeforeToolCall({
    agent,
    toolUse: toolUse("get_weather", "call_1", { city: "Paris" }),
  } as never);
  state.onAfterToolCall({
    agent,
    toolUse: toolUse("get_weather", "call_1", { city: "Paris" }),
    result: {
      content: [{ text: "sunny in Paris" }],
      status: "success",
      toolUseId: "call_1",
    },
  } as never);

  // A failing call: the error is what marks the decision failed.
  state.onBeforeToolCall({
    agent,
    toolUse: toolUse("get_weather", "call_2", { city: "Nowhere" }),
  } as never);
  state.onAfterToolCall({
    agent,
    toolUse: toolUse("get_weather", "call_2", { city: "Nowhere" }),
    result: {
      content: [{ text: "weather service down" }],
      status: "error",
      toolUseId: "call_2",
    },
    error: new Error("weather service down"),
  } as never);

  state.onAfterInvocation({ agent } as never);
  await state.flush();
  console.log("\nEvents above were printed, not sent.");
}

await bedrockDemo();
await strandsDemo();
