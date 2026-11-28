/**
 * Offline example: drive the AAGATE GCP callbacks with fake ADK
 * inputs. No GCP account, no model API key, no AAGATE server — the
 * sink just prints the telemetry events the callbacks would have
 * POSTed.
 *
 * Run: npm run example:offline (from packages/agent-sdk/gcp)
 */
import { AagateCallbackState } from "../src/index.ts";

type PrintEvent = { eventType: string; payload: Record<string, unknown> };

class PrintSink {
  register(input: { name: string; model?: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    console.log(`register(name=${JSON.stringify(input.name)}, model=${JSON.stringify(input.model)}) called`);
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

const tool = (name: string) => ({ name });
const context = (functionCallId?: string, invocationId = "inv-offline") => ({
  functionCallId,
  invocationId,
  agentName: "WeatherAgent",
});

const state = new AagateCallbackState({
  baseUrl: "http://localhost:9002",
  name: "Offline Demo Agent",
  sink: new PrintSink(),
});

// Run start: registers the agent and sends a "Run started." heartbeat.
state.onBeforeAgent(context(undefined) as never);
await state.flush();

// A successful get_weather call: invocation joined to its decision by
// functionCallId "call_1".
state.onBeforeTool({
  tool: tool("get_weather") as never,
  args: { city: "Paris" },
  context: context("call_1") as never,
});
state.onAfterTool({
  tool: tool("get_weather") as never,
  args: { city: "Paris" },
  context: context("call_1") as never,
  response: { result: "sunny in Paris" },
});

// A failing call: the TypeScript runner normalizes a thrown tool error
// into an `{error}` response, and afterTool records the failed decision.
state.onBeforeTool({
  tool: tool("get_weather") as never,
  args: { city: "Nowhere" },
  context: context("call_2") as never,
});
state.onAfterTool({
  tool: tool("get_weather") as never,
  args: { city: "Nowhere" },
  context: context("call_2") as never,
  response: { error: "weather service down" },
});

// An MCP tool is reported verbatim as its tool name.
state.onBeforeTool({
  tool: tool("github__search_repositories") as never,
  args: { query: "aagate" },
  context: context("call_3") as never,
});
state.onAfterTool({
  tool: tool("github__search_repositories") as never,
  args: { query: "aagate" },
  context: context("call_3") as never,
  response: { result: "[]" },
});

state.onAfterAgent(context(undefined) as never);
await state.flush();
console.log("\nEvents above were printed, not sent.");
