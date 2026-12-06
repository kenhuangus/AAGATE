import { beforeEach, describe, expect, it } from "vitest";
import { GET as dependencyGraphGet } from "@/app/api/dependency-graph/route";
import {
  DELETE as telemetryDelete,
  POST as telemetryPost,
} from "@/app/api/telemetry/route";
import type { DependencyGraph } from "@/lib/dependency-graph";

// Unique agent ids per run so parallel test files sharing the
// in-memory telemetry stream cannot see each other's agents.
const RUN = `dg-${Date.now()}`;
const A = `${RUN}-a`;
const B = `${RUN}-b`;
const C = `${RUN}-c`;

function telemetryRequest(event: Record<string, unknown>) {
  return new Request("http://localhost/api/telemetry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
}

async function postTelemetry(event: Record<string, unknown>) {
  const response = await telemetryPost(telemetryRequest(event));
  expect(response.status).toBe(202);
}

async function getGraph(query = "") {
  const response = await dependencyGraphGet(
    new Request(`http://localhost/api/dependency-graph${query}`)
  );
  expect(response.status).toBe(200);
  return (await response.json()) as DependencyGraph & {
    blastRadius?: {
      from: string;
      nodeIds: string[];
      agentIds: string[];
      toolIds: string[];
      edgeIds: string[];
    };
  };
}

describe("GET /api/dependency-graph", () => {
  beforeEach(async () => {
    await telemetryDelete();
  });

  it("returns an empty graph when the telemetry stream is empty", async () => {
    const graph = await getGraph();
    expect(graph.nodes).toEqual([]);
    expect(graph.edges).toEqual([]);
    expect(graph.counts).toEqual({ agents: 0, tools: 0, handoffEdges: 0, toolEdges: 0 });
  });

  it("builds agent + tool nodes from tool calls posted through POST /api/telemetry", async () => {
    await postTelemetry({
      eventType: "tool.invocation",
      timestamp: "2026-11-29T10:00:00.000Z",
      payload: { agentId: A, tool: "web_search", target: "https://example.com" },
    });
    await postTelemetry({
      eventType: "tool.invocation",
      timestamp: "2026-11-29T10:01:00.000Z",
      payload: { agentId: B, tool: "web_search", target: "https://example.com" },
    });

    const graph = await getGraph();
    expect(graph.counts).toEqual({ agents: 2, tools: 1, handoffEdges: 0, toolEdges: 2 });
    const tool = graph.nodes.find((n) => n.id === "tool:web_search");
    expect(tool?.kind).toBe("tool");
    if (tool?.kind === "tool") {
      expect(tool.agentIds).toEqual([A, B]);
      expect(tool.callCount).toBe(2);
    }
    // Shared tool use alone creates no agent-to-agent edge.
    expect(graph.edges.filter((e) => e.kind === "handoff")).toEqual([]);
  });

  it("end to end: synthetic handoff events posted through the pipeline appear as edges", async () => {
    await postTelemetry({
      eventType: "tool.invocation",
      timestamp: "2026-11-29T10:00:00.000Z",
      payload: { agentId: A, tool: "web_search", target: "https://example.com" },
    });
    await postTelemetry({
      eventType: "agent.handoff",
      timestamp: "2026-11-29T10:01:00.000Z",
      payload: { agentId: A, targetAgentId: B },
    });
    await postTelemetry({
      eventType: "agent.handoff",
      timestamp: "2026-11-29T10:02:00.000Z",
      payload: { agentId: B, targetAgentId: C },
    });
    await postTelemetry({
      eventType: "tool.invocation",
      timestamp: "2026-11-29T10:03:00.000Z",
      payload: { agentId: C, tool: "file_write", target: "/tmp/out.txt" },
    });

    const graph = await getGraph();
    expect(graph.counts).toEqual({ agents: 3, tools: 2, handoffEdges: 2, toolEdges: 2 });
    const handoffs = graph.edges.filter((e) => e.kind === "handoff");
    expect(handoffs.map((e) => `${e.from}->${e.to}`)).toEqual([
      `agent:${A}->agent:${B}`,
      `agent:${B}->agent:${C}`,
    ]);
    expect(handoffs[0]).toMatchObject({
      count: 1,
      exampleEventType: "agent.handoff",
    });
  });

  it("returns the blast radius for ?agentId=, direct + transitive", async () => {
    await postTelemetry({
      eventType: "agent.handoff",
      timestamp: "2026-11-29T10:00:00.000Z",
      payload: { agentId: A, targetAgentId: B },
    });
    await postTelemetry({
      eventType: "agent.handoff",
      timestamp: "2026-11-29T10:01:00.000Z",
      payload: { agentId: B, targetAgentId: C },
    });
    await postTelemetry({
      eventType: "tool.invocation",
      timestamp: "2026-11-29T10:02:00.000Z",
      payload: { agentId: C, tool: "file_write", target: "/tmp/out.txt" },
    });

    const graph = await getGraph(`?agentId=${A}`);
    expect(graph.blastRadius?.from).toBe(`agent:${A}`);
    expect(graph.blastRadius?.agentIds).toEqual([`agent:${A}`, `agent:${B}`, `agent:${C}`]);
    expect(graph.blastRadius?.toolIds).toEqual(["tool:file_write"]);
  });

  it("404s on ?agentId= for an agent with no node in the graph", async () => {
    const response = await dependencyGraphGet(
      new Request("http://localhost/api/dependency-graph?agentId=no-such-agent")
    );
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("Unknown agent");
  });
});
