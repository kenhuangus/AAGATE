/**
 * Real-wiring tests (TypeScript): the pollers against a local HTTP
 * server standing in for the Azure endpoints. Offline, no Azure
 * account, no credentials: the server serves the recorded run-step
 * fixtures and a recorded Log Analytics response, and the pollers run
 * their real `fetch` code against it.
 */

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CopilotPoller, createLogAnalyticsQueryFn } from "./copilot.ts";
import { FoundryPoller, createRestFetcher } from "./foundry.ts";
import type { TelemetryEventInput } from "./foundry.ts";

function loadFixture(name: string): unknown {
  const url = new URL(`../../python/tests/fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf-8"));
}

class FakeSink {
  events: TelemetryEventInput[] = [];
  registrations: string[] = [];

  async register(input: { name: string }): Promise<{
    agentId: string;
    dashboardUrl: string;
    did: string;
    spiffeId: string;
  }> {
    this.registrations.push(input.name);
    return {
      agentId: "agent-test-1",
      dashboardUrl: "http://localhost:9002/agent/agent-test-1",
      did: "did:aagate:agent-test-1",
      spiffeId: "spiffe://aagate/agent-test-1",
    };
  }

  async sendTelemetryEvent(event: TelemetryEventInput): Promise<void> {
    this.events.push(event);
  }
}

const recordedRows = [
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
];

let baseUrl = "";
let server: ReturnType<typeof createServer>;

beforeAll(
  () =>
    new Promise<void>((resolve) => {
      server = createServer((req, res) => {
        const url = req.url ?? "";
        if (url.startsWith("/threads/thread_1/runs/run_1/steps")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(loadFixture("run_steps_completed.json")));
          return;
        }
        if (url.startsWith("/threads/thread_1/runs/run_1")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "run_1", status: "completed" }));
          return;
        }
        if (url.startsWith("/workspaces/ws-1/query")) {
          let body = "";
          req.on("data", (chunk) => {
            body += chunk;
          });
          req.on("end", () => {
            const parsed = JSON.parse(body) as { query: string };
            expect(parsed.query).toContain("customEvents");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                tables: [
                  {
                    name: "PrimaryResult",
                    columns: [{ name: "timestamp" }, { name: "name" }, { name: "customDimensions" }],
                    rows: recordedRows.map((row) => [row.timestamp, row.name, row.customDimensions]),
                  },
                ],
              }),
            );
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, "127.0.0.1", () => {
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve();
      });
    }),
);

afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    }),
);

describe("real fetch wiring", () => {
  it("polls run steps over real HTTP and reports the tool calls", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const fetcher = createRestFetcher({
      endpoint: baseUrl,
      getToken: async () => "fake-token",
    });
    const poller = new FoundryPoller({
      baseUrl: "http://localhost:9002",
      stepsFetcher: fetcher.listSteps,
      runFetcher: fetcher.getRun,
      sink,
      onError: (message) => errors.push(message),
    });
    const status = await poller.pollUntilTerminal("thread_1", "run_1", 10, 5000);
    expect(errors).toEqual([]);
    expect(status).toBe("completed");
    expect(sink.registrations).toEqual(["asst_weather"]);
    expect(sink.events.filter((e) => e.eventType === "tool.invocation")).toHaveLength(5);
    expect(sink.events.filter((e) => e.eventType === "tool.decision")).toHaveLength(5);
  });

  it("queries Log Analytics over real HTTP and reports the pair", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const queryFn = createLogAnalyticsQueryFn({
      workspaceId: "ws-1",
      getToken: async () => "fake-token",
      queryBaseUrl: baseUrl,
    });
    const poller = new CopilotPoller({
      baseUrl: "http://localhost:9002",
      queryFn,
      workspaceId: "ws-1",
      sink,
      onError: (message) => errors.push(message),
    });
    const counts = await poller.pollOnce();
    expect(errors).toEqual([]);
    expect(counts).toEqual({ newCalls: 1, skippedRows: 0 });
    expect(sink.events.filter((e) => e.eventType === "tool.invocation")).toHaveLength(1);
    expect(sink.events.filter((e) => e.eventType === "tool.decision")).toHaveLength(1);
    expect(sink.events[1].payload.tool).toBe("lookup_order");
  });
});
