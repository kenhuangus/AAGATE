/**
 * Unit tests for the Copilot Studio Application Insights poller
 * (TypeScript). Offline, no Azure account, no SDK install: the
 * poller is driven with a fake query function returning recorded
 * rows.
 */

import { describe, expect, it } from "vitest";
import {
  CopilotPoller,
  defaultKql,
  parseLogsResponse,
  rowToToolCall,
} from "./copilot.ts";
import type { TelemetryEventInput } from "./copilot.ts";

function recordedRows(): Record<string, unknown>[] {
  const now = new Date(Date.now() - 600_000).toISOString();
  const earlier = new Date(Date.now() - 900_000).toISOString();
  return [
    {
      timestamp: earlier,
      name: "ToolExecution",
      customDimensions: {
        conversationId: "conv-1",
        toolName: "lookup_order",
        target: "order-123",
        result: "shipped",
        success: true,
      },
    },
    {
      timestamp: now,
      name: "ToolExecution",
      customDimensions: {
        conversationId: "conv-1",
        toolName: "cancel_order",
        result: "not permitted",
        success: false,
      },
    },
    {
      timestamp: now,
      name: "ToolExecution",
      customDimensions: {
        conversationId: "conv-2",
        actionName: "create_ticket",
        topicName: "Support",
        result: "ticket-9",
      },
    },
    {
      timestamp: now,
      name: "SessionStart",
      customDimensions: { conversationId: "conv-2" },
    },
    {
      timestamp: now,
      name: "ToolExecution",
      customDimensions: { toolName: "orphan_tool" },
    },
  ];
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

describe("parseLogsResponse", () => {
  it("parses the Log Analytics table shape", () => {
    const payload = {
      tables: [
        {
          name: "PrimaryResult",
          columns: [{ name: "timestamp" }, { name: "name" }, { name: "customDimensions" }],
          rows: recordedRows().map((row) => [row.timestamp, row.name, row.customDimensions]),
        },
      ],
    };
    const rows = parseLogsResponse(payload);
    expect(rows).toHaveLength(5);
    expect(rows[0].name).toBe("ToolExecution");
    expect((rows[0].customDimensions as Record<string, unknown>).toolName).toBe("lookup_order");
  });

  it("passes a bare list through", () => {
    const rows = recordedRows();
    expect(parseLogsResponse(rows)).toEqual(rows);
    expect(parseLogsResponse(null)).toEqual([]);
    expect(parseLogsResponse({ tables: [] })).toEqual([]);
  });
});

describe("rowToToolCall", () => {
  it("maps tool name, target, result and success", () => {
    const call = rowToToolCall(recordedRows()[0]);
    expect(call?.conversationId).toBe("conv-1");
    expect(call?.tool).toBe("lookup_order");
    expect(call?.target).toBe("order-123");
    expect(call?.result).toBe("shipped");
    expect(call?.success).toBe(true);
  });

  it("maps a failed call and the action-name fallback", () => {
    const failed = rowToToolCall(recordedRows()[1]);
    expect(failed?.success).toBe(false);
    expect(failed?.result).toBe("not permitted");
    const action = rowToToolCall(recordedRows()[2]);
    expect(action?.tool).toBe("create_ticket");
    expect(action?.target).toBe("Support");
    expect(action?.success).toBe(true);
  });

  it("skips rows without a tool or a conversation", () => {
    expect(rowToToolCall(recordedRows()[3])).toBeUndefined();
    expect(rowToToolCall(recordedRows()[4])).toBeUndefined();
    expect(rowToToolCall({ timestamp: "x", name: "y" })).toBeUndefined();
  });

  it("offers the event-name-as-tool opt-in", () => {
    const row = {
      timestamp: "2026-11-28T21:00:00Z",
      name: "lookup_order",
      customDimensions: { conversationId: "conv-9" },
    };
    expect(rowToToolCall(row)).toBeUndefined();
    expect(rowToToolCall(row, true)?.tool).toBe("lookup_order");
  });

  it("keeps the default KQL broad and documented", () => {
    expect(defaultKql()).toContain("customEvents");
    expect(defaultKql()).toContain("conversationId");
  });
});

describe("CopilotPoller", () => {
  function makePoller(rows: Record<string, unknown>[] = recordedRows()) {
    const sink = new FakeSink();
    const errors: string[] = [];
    const poller = new CopilotPoller({
      baseUrl: "http://localhost:9002",
      queryFn: async () => rows,
      workspaceId: "ws-1",
      name: "Support Agent",
      sink,
      onError: (message) => errors.push(message),
    });
    return { poller, sink, errors };
  }

  it("reports invocation/decision pairs with the lag visible", async () => {
    const { poller, sink, errors } = makePoller();
    const counts = await poller.pollOnce();
    expect(errors).toEqual([]);
    expect(counts).toEqual({ newCalls: 3, skippedRows: 2 });
    expect(sink.registrations).toEqual(["Support Agent"]);
    const invocations = sink.events.filter((e) => e.eventType === "tool.invocation");
    const decisions = sink.events.filter((e) => e.eventType === "tool.decision");
    expect(invocations).toHaveLength(3);
    expect(decisions).toHaveLength(3);
    for (const [invocation, decision] of invocations.map((inv, i) => [inv, decisions[i]] as const)) {
      expect(invocation.payload.function_call_id).toBe(decision.payload.function_call_id);
    }
    for (const event of sink.events) {
      if (event.eventType === "tool.invocation" || event.eventType === "tool.decision") {
        expect(event.payload.source).toBe("copilot-studio-app-insights");
        expect(event.payload.conversationId).toBeDefined();
        expect(event.payload.sourceTimestamp).toBeDefined();
        expect(typeof event.payload.ingestLagMs).toBe("number");
        expect(event.payload.ingestLagMs as number).toBeGreaterThanOrEqual(0);
      }
    }
    const failed = decisions.find((e) => e.payload.tool === "cancel_order");
    expect(failed?.payload.success).toBe(false);
    expect(failed?.payload.error).toBe("not permitted");
  });

  it("is idempotent across polls", async () => {
    const { poller, sink } = makePoller();
    await poller.pollOnce();
    const counts = await poller.pollOnce();
    expect(counts).toEqual({ newCalls: 0, skippedRows: 5 });
    expect(sink.events.filter((e) => e.eventType === "tool.invocation")).toHaveLength(3);
    expect(sink.events.filter((e) => e.eventType === "tool.decision")).toHaveLength(3);
  });

  it("never throws on a query failure", async () => {
    const sink = new FakeSink();
    const errors: string[] = [];
    const poller = new CopilotPoller({
      baseUrl: "http://localhost:9002",
      queryFn: async () => {
        throw new Error("query failed");
      },
      workspaceId: "ws-1",
      sink,
      onError: (message) => errors.push(message),
    });
    const counts = await poller.pollOnce();
    expect(counts).toEqual({ newCalls: 0, skippedRows: 0 });
    expect(sink.events).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});
