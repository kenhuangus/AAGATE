/**
 * Offline example: drive both TypeScript pollers with fake fetchers.
 * No Azure account, no credentials, no AAGATE server — the sink just
 * prints the telemetry events the pollers would have POSTed.
 *
 * Run from packages/agent-sdk/microsoft:
 *
 *   npm run example:offline
 */

import { readFileSync } from "node:fs";
import { CopilotPoller } from "../src/copilot.ts";
import { FoundryPoller, parseRunStepsResponse } from "../src/foundry.ts";
import type { TelemetryEventInput } from "../src/foundry.ts";

class PrintSink {
  async register(input: { name: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    console.log(`register(name=${JSON.stringify(input.name)}) called`);
    return {
      agentId: "offline-demo-1",
      dashboardUrl: "http://localhost:9002/agent/offline-demo-1",
      did: "did:aagate:offline-demo-1",
      spiffeId: "spiffe://aagate/offline-demo-1",
    };
  }

  async sendTelemetryEvent(event: TelemetryEventInput): Promise<void> {
    console.log(JSON.stringify(event));
  }
}

async function main(): Promise<void> {
  console.log("=== (b) Foundry run-steps poller (recorded fixture) ===");
  const fixture = JSON.parse(
    readFileSync(new URL("../../python/tests/fixtures/run_steps_completed.json", import.meta.url), "utf-8"),
  );
  const steps = parseRunStepsResponse(fixture);
  const foundry = new FoundryPoller({
    baseUrl: "http://localhost:9002",
    stepsFetcher: async () => steps,
    name: "Offline Demo Agent",
    sink: new PrintSink(),
  });
  console.log("(poll counts:", await foundry.pollRun("thread_1", "run_1"), ")");

  console.log("\n=== (c) Copilot Studio App Insights poller (recorded rows) ===");
  console.log("(lag is the point here: these rows arrived minutes after the calls)");
  const copilot = new CopilotPoller({
    baseUrl: "http://localhost:9002",
    queryFn: async () => [
      {
        timestamp: new Date(Date.now() - 600_000).toISOString(),
        name: "ToolExecution",
        customDimensions: {
          conversationId: "conv-1",
          toolName: "lookup_order",
          target: "order-123",
          result: "shipped",
          success: true,
        },
      },
    ],
    workspaceId: "ws-offline-demo",
    name: "Offline Demo Agent",
    sink: new PrintSink(),
  });
  console.log("(poll counts:", await copilot.pollOnce(), ")");
  console.log("\nEvents above were printed, not sent.");
}

await main();
