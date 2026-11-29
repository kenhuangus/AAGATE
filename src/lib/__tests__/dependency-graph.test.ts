import { describe, expect, it } from "vitest";
import {
  buildDependencyGraph,
  computeBlastRadius,
  handoffTargetOf,
  type TelemetryEvent,
} from "@/lib/dependency-graph";

function event(
  eventType: string,
  timestamp: string,
  payload: Record<string, unknown>
): TelemetryEvent {
  return { eventType, timestamp, payload };
}

const T0 = "2026-11-29T10:00:00.000Z";
const T1 = "2026-11-29T10:01:00.000Z";
const T2 = "2026-11-29T10:02:00.000Z";

describe("buildDependencyGraph: agent and tool nodes", () => {
  it("builds one agent node per caller and one tool node per tool", () => {
    const graph = buildDependencyGraph([
      event("tool.invocation", T0, { agentId: "agent-a", tool: "web_search", target: "https://example.com" }),
      event("tool.invocation", T1, { agentId: "agent-a", tool: "web_search", target: "https://example.com/x" }),
      event("tool.invocation", T2, { agentId: "agent-b", tool: "file_read", target: "/data/a.txt" }),
    ]);
    expect(graph.counts).toEqual({ agents: 2, tools: 2, handoffEdges: 0, toolEdges: 2 });
    // Two web_search calls from one agent are one edge with count 2.
    const webSearchEdge = graph.edges.find((e) => e.to === "tool:web_search");
    expect(webSearchEdge?.count).toBe(2);
    const agentA = graph.nodes.find((n) => n.id === "agent:agent-a");
    expect(agentA?.kind).toBe("agent");
    if (agentA?.kind === "agent") {
      expect(agentA.label).toBe("agent-a");
      expect(agentA.riskScore).toBeNull();
      expect(agentA.quarantined).toBe(false);
    }
    const tool = graph.nodes.find((n) => n.id === "tool:web_search");
    expect(tool?.kind).toBe("tool");
    if (tool?.kind === "tool") {
      expect(tool.callCount).toBe(2);
      expect(tool.agentIds).toEqual(["agent-a"]);
      expect(tool.deniedCount).toBe(0);
    }
  });

  it("carries enrichment onto agent nodes and counts denied tool calls", () => {
    const graph = buildDependencyGraph(
      [
        event("tool.invocation", T0, { agentId: "agent-a", tool: "shell_exec", target: "ls" }),
        event("tool.decision", T1, {
          agentId: "agent-a",
          tool: "shell_exec",
          policy: { decision: "deny", policyIds: ["no-shell"] },
        }),
      ],
      new Map([
        ["agent-a", { name: "Janus", riskScore: 42, status: "Warning", quarantined: true, baselineState: "active", driftFlagCount: 2, injectionFlagCount: 1 }],
      ])
    );
    const agent = graph.nodes.find((n) => n.id === "agent:agent-a");
    if (agent?.kind !== "agent") throw new Error("expected agent node");
    expect(agent.name).toBe("Janus");
    expect(agent.riskScore).toBe(42);
    expect(agent.status).toBe("Warning");
    expect(agent.quarantined).toBe(true);
    expect(agent.baselineState).toBe("active");
    expect(agent.driftFlagCount).toBe(2);
    expect(agent.injectionFlagCount).toBe(1);
    const tool = graph.nodes.find((n) => n.id === "tool:shell_exec");
    if (tool?.kind !== "tool") throw new Error("expected tool node");
    expect(tool.callCount).toBe(2);
    expect(tool.deniedCount).toBe(1);
  });

  it("uses the registered name for an agent with no enrichment", () => {
    const graph = buildDependencyGraph([
      event("agent.registered", T0, {
        agent: { id: "agent-a", name: "Janus", type: "Autonomous Agent", model: "m", version: "1" },
      }),
      event("agent.heartbeat", T1, { agentId: "agent-a" }),
    ]);
    const agent = graph.nodes.find((n) => n.id === "agent:agent-a");
    if (agent?.kind !== "agent") throw new Error("expected agent node");
    expect(agent.label).toBe("Janus");
    expect(graph.counts.tools).toBe(0);
  });

  it("builds an empty graph from no events", () => {
    expect(buildDependencyGraph([])).toEqual({
      nodes: [],
      edges: [],
      counts: { agents: 0, tools: 0, handoffEdges: 0, toolEdges: 0 },
    });
  });
});

describe("buildDependencyGraph: shared tools are not agent-to-agent edges", () => {
  it("two agents sharing a tool get one shared tool node and no handoff edge", () => {
    const graph = buildDependencyGraph([
      event("tool.invocation", T0, { agentId: "agent-a", tool: "web_search", target: "https://example.com" }),
      event("tool.invocation", T1, { agentId: "agent-b", tool: "web_search", target: "https://example.com" }),
    ]);
    expect(graph.counts.handoffEdges).toBe(0);
    expect(graph.edges.filter((e) => e.kind === "handoff")).toEqual([]);
    const tool = graph.nodes.find((n) => n.id === "tool:web_search");
    if (tool?.kind !== "tool") throw new Error("expected tool node");
    expect(tool.agentIds).toEqual(["agent-a", "agent-b"]);
    expect(tool.callCount).toBe(2);
    expect(graph.edges.filter((e) => e.kind === "uses-tool")).toHaveLength(2);
  });
});

describe("handoffTargetOf: what counts as a handoff", () => {
  const known = new Set(["agent-a", "agent-b", "agent-c"]);

  it("recognizes agent.handoff events naming the target in targetAgentId", () => {
    expect(
      handoffTargetOf(
        event("agent.handoff", T0, { agentId: "agent-a", targetAgentId: "agent-b" }),
        known
      )
    ).toBe("agent-b");
  });

  it("recognizes agent.invoke tool calls naming the target in delegateTo", () => {
    expect(
      handoffTargetOf(
        event("tool.invocation", T0, { agentId: "agent-a", tool: "agent.invoke", delegateTo: "agent-c" }),
        known
      )
    ).toBe("agent-c");
  });

  it("recognizes an agent.invoke call whose target string is a known agent id", () => {
    expect(
      handoffTargetOf(
        event("tool.invocation", T0, { agentId: "agent-a", tool: "agent.invoke", target: "agent-b" }),
        known
      )
    ).toBe("agent-b");
  });

  it("does NOT treat a plain tool call as a handoff, even with a target agent id in the payload", () => {
    expect(
      handoffTargetOf(
        event("tool.invocation", T0, { agentId: "agent-a", tool: "web_search", targetAgentId: "agent-b" }),
        known
      )
    ).toBeNull();
  });

  it("does NOT accept a bare target string that is not a known agent id", () => {
    expect(
      handoffTargetOf(
        event("tool.invocation", T0, { agentId: "agent-a", tool: "agent.invoke", target: "https://api.example.com/agent-b" }),
        known
      )
    ).toBeNull();
  });

  it("drops a handoff to the caller itself", () => {
    expect(
      handoffTargetOf(
        event("agent.handoff", T0, { agentId: "agent-a", targetAgentId: "agent-a" }),
        known
      )
    ).toBeNull();
  });

  it("does NOT count co-occurrence, shared targets, or shared sessions as a handoff", () => {
    expect(
      handoffTargetOf(
        event("tool.invocation", T0, { agentId: "agent-a", tool: "web_search", target: "https://example.com", sessionId: "s-1" }),
        known
      )
    ).toBeNull();
  });
});

describe("buildDependencyGraph: handoff edges carry evidence", () => {
  it("creates one handoff edge per (caller, target) pair with count and first/last seen", () => {
    const graph = buildDependencyGraph([
      event("agent.handoff", T0, { agentId: "agent-a", targetAgentId: "agent-b" }),
      event("tool.invocation", T1, { agentId: "agent-a", tool: "agent.invoke", targetAgentId: "agent-b" }),
      event("tool.invocation", T2, { agentId: "agent-b", tool: "web_search", target: "https://example.com" }),
    ]);
    expect(graph.counts.handoffEdges).toBe(1);
    const edge = graph.edges.find((e) => e.kind === "handoff");
    expect(edge).toMatchObject({
      from: "agent:agent-a",
      to: "agent:agent-b",
      kind: "handoff",
      count: 2,
      firstSeen: T0,
      lastSeen: T1,
      exampleEventType: "agent.handoff",
      exampleTimestamp: T0,
    });
    // The handoff target becomes an agent node even though it also calls tools.
    expect(graph.nodes.find((n) => n.id === "agent:agent-b")).toBeDefined();
    // A handoff to an agent never seen elsewhere still creates its node.
    const graph2 = buildDependencyGraph([
      event("agent.handoff", T0, { agentId: "agent-a", targetAgentId: "agent-ghost" }),
    ]);
    expect(graph2.nodes.find((n) => n.id === "agent:agent-ghost")).toBeDefined();
    expect(graph2.counts.agents).toBe(2);
  });
});

describe("computeBlastRadius", () => {
  function chainGraph(): ReturnType<typeof buildDependencyGraph> {
    return buildDependencyGraph([
      event("agent.handoff", T0, { agentId: "agent-a", targetAgentId: "agent-b" }),
      event("agent.handoff", T1, { agentId: "agent-b", targetAgentId: "agent-c" }),
      event("tool.invocation", T2, { agentId: "agent-c", tool: "file_write", target: "/tmp/x" }),
      event("tool.invocation", T2, { agentId: "agent-a", tool: "web_search", target: "https://example.com" }),
    ]);
  }

  it("returns direct + transitive downstream nodes, start first", () => {
    const radius = computeBlastRadius(chainGraph(), "agent:agent-a");
    expect(radius).not.toBeNull();
    expect(radius?.nodeIds).toEqual([
      "agent:agent-a",
      "agent:agent-b",
      "tool:web_search",
      "agent:agent-c",
      "tool:file_write",
    ]);
    expect(radius?.agentIds).toEqual(["agent:agent-a", "agent:agent-b", "agent:agent-c"]);
    expect(radius?.toolIds).toEqual(["tool:web_search", "tool:file_write"]);
    expect(radius?.edgeIds).toHaveLength(4);
  });

  it("accepts a bare agent id and stops at a tool sink", () => {
    const radius = computeBlastRadius(chainGraph(), "agent-c");
    expect(radius?.nodeIds).toEqual(["agent:agent-c", "tool:file_write"]);
    expect(radius?.edgeIds).toHaveLength(1);
  });

  it("handles cycles without looping: A -> B -> A terminates", () => {
    const graph = buildDependencyGraph([
      event("agent.handoff", T0, { agentId: "agent-a", targetAgentId: "agent-b" }),
      event("agent.handoff", T1, { agentId: "agent-b", targetAgentId: "agent-a" }),
      event("agent.handoff", T1, { agentId: "agent-b", targetAgentId: "agent-c" }),
    ]);
    const radius = computeBlastRadius(graph, "agent:agent-a");
    expect(radius?.nodeIds).toEqual(["agent:agent-a", "agent:agent-b", "agent:agent-c"]);
    expect(radius?.edgeIds).toHaveLength(3);
  });

  it("returns null for an unknown node", () => {
    expect(computeBlastRadius(chainGraph(), "agent:nope")).toBeNull();
    expect(computeBlastRadius(chainGraph(), "tool:nope")).toBeNull();
  });

  it("an agent with no handoffs reaches only itself and its own tools", () => {
    const graph = buildDependencyGraph([
      event("tool.invocation", T0, { agentId: "agent-a", tool: "web_search", target: "https://example.com" }),
    ]);
    const radius = computeBlastRadius(graph, "agent:agent-a");
    expect(radius?.nodeIds).toEqual(["agent:agent-a", "tool:web_search"]);
  });
});
