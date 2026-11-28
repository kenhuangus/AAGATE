// Offline demo: runs an OpenAI Agents agent against a ScriptedModel
// (no API key, no network) and prints the AAGATE telemetry the processor
// would send, instead of posting it to a dashboard.
//
// Run: `npm run example`  (node --experimental-strip-types)

import {
  Agent,
  Runner,
  setTraceProcessors,
  setTracingDisabled,
  tool,
} from "@openai/agents";
import { ScriptedModel, assistantMessage, functionCall, modelResponse } from "@openai/agents/testing";
import { z } from "zod";
import { AagateTracingProcessor, type TelemetrySink } from "../src/index.ts";

// A sink that logs instead of posting: the shape the real
// `createClientSink` / `createSink` implement.
const loggingSink: TelemetrySink = {
  register: async (input) => {
    console.log("[register]", JSON.stringify(input));
    return {
      agentId: "demo-agent-1",
      dashboardUrl: "http://localhost:9002/agent/demo-agent-1",
      did: "did:demo",
      spiffeId: "spiffe://demo/agent",
    };
  },
  sendTelemetry: async (agentId, event) => {
    console.log(`[telemetry ${agentId}]`, event.eventType, JSON.stringify(event.payload));
  },
};

setTracingDisabled(false);

const processor = new AagateTracingProcessor(loggingSink, {
  model: "gpt-4.1",
  version: "1.0.0",
  heartbeatIntervalMs: 60_000,
});
setTraceProcessors([processor]);

const getWeather = tool({
  name: "get_weather",
  description: "Get the weather for a city.",
  parameters: z.object({ city: z.string() }),
  execute: async ({ city }) => `sunny in ${city}`,
});

const agent = new Agent({
  name: "DemoAgent",
  model: new ScriptedModel([
    modelResponse([functionCall("get_weather", { city: "Paris" }, { callId: "c1" })]),
    modelResponse([assistantMessage("It is sunny in Paris.")]),
  ]),
  tools: [getWeather],
});

const result = await new Runner().run(agent, "What is the weather in Paris?");
console.log("Final output:", result.finalOutput);
await processor.shutdown();
