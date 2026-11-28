/**
 * Live quickstart: run one ADK agent turn with AAGATE callbacks
 * attached. Needs a Gemini API key (GOOGLE_GENAI_API_KEY) or Vertex AI
 * credentials, and a running AAGATE dashboard. `@google/adk` is an
 * optional peer dependency: install it first
 * (`npm install` from packages/agent-sdk/gcp — version pinned to 2.5.0).
 *
 * Run: AAGATE_URL=http://localhost:9002 npm run example
 *   (from packages/agent-sdk/gcp)
 */
import { LlmAgent, FunctionTool } from "@google/adk";
import { z } from "zod";

import { aagateCallbacks, runAdkWithAagate } from "../src/index.ts";

const baseUrl = process.env.AAGATE_URL ?? "http://localhost:9002";

const { callbacks, state } = aagateCallbacks({
  baseUrl,
  name: "WeatherAgent",
  model: "gemini-2.5-flash",
});

const agent = new LlmAgent({
  name: "WeatherAgent",
  model: "gemini-2.5-flash",
  instruction: "Answer weather questions with the get_weather tool.",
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

for await (const event of runAdkWithAagate(
  agent,
  "What is the weather in Paris?",
  { state },
)) {
  console.log(`[${(event as { constructor?: { name?: string } }).constructor?.name ?? "Event"}]`);
}

console.log("Done. Check the AAGATE dashboard for the run's telemetry.");
