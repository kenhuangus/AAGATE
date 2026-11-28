/**
 * Quickstart: a real Bedrock agent run and a real Strands agent run
 * reported to AAGATE. Needs AWS credentials + a Bedrock agent for the
 * first half, and a model for the second (a Bedrock model by default —
 * swap in any Strands model, e.g. Ollama, for a fully local run).
 *
 * Run: npm run example (from packages/agent-sdk/aws)
 */
import { BedrockAgentRuntimeClient } from "@aws-sdk/client-bedrock-agent-runtime";
import { Agent, tool } from "@strands-agents/sdk";
import { BedrockModel } from "@strands-agents/sdk/models/bedrock";
import { z } from "zod";

import { aagateHooks, runBedrockWithAagate } from "../src/index.ts";

const BASE_URL = "http://localhost:9002";

async function bedrockQuickstart(): Promise<void> {
  const client = new BedrockAgentRuntimeClient({ region: "us-east-1" });
  const decoder = new TextDecoder();
  let text = "";
  for await (const event of runBedrockWithAagate(
    client,
    process.env.BEDROCK_AGENT_ID ?? "",
    process.env.BEDROCK_AGENT_ALIAS_ID ?? "TSTALIASID",
    "aagate-session-1",
    "What is the weather in Paris?",
    BASE_URL,
  )) {
    if (event.chunk?.bytes) text += decoder.decode(event.chunk.bytes);
  }
  console.log(text);
}

async function strandsQuickstart(): Promise<void> {
  const { state, attach } = aagateHooks({
    baseUrl: BASE_URL,
    name: "WeatherAgent",
    model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
  });
  const agent = new Agent({
    name: "WeatherAgent",
    model: new BedrockModel({
      modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
      region: "us-east-1",
    }),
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
  });
  await attach(agent);
  try {
    const result = await agent.invoke("What is the weather in Paris?");
    console.log(result.lastMessage);
  } finally {
    await state.flush();
  }
}

await bedrockQuickstart();
await strandsQuickstart();
