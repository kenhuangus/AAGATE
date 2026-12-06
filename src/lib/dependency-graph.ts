import type { TelemetryEvent } from "@/lib/telemetry-stream";

export type { TelemetryEvent } from "@/lib/telemetry-stream";

// This module is PURE and has no runtime imports: the client graph
// component imports computeBlastRadius from it, and any server-only
// import (telemetry-agent-store, data-store, fs) would break the
// client bundle. The three small event readers below are inlined
// from src/lib/baselines.ts / src/lib/telemetry-analysis.ts rather
// than imported, for exactly that reason. The live wiring that reads
// the stream and the stores lives in src/lib/dependency-graph-server.ts
// (server only) and calls buildDependencyGraph from here.

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Caller agent id: payload.agentId, else payload.agent.id. */
export function agentIdOfEvent(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.agentId === "string" && payload.agentId.trim() !== "") {
    return payload.agentId;
  }
  const agent = asRecord(payload.agent);
  if (typeof agent.id === "string" && agent.id.trim() !== "") return agent.id;
  return "unknown";
}

/**
 * Tool name: payload.tool may be a string or {name}; payload.action may
 * carry the tool name.
 */
export function toolNameOfEvent(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.tool === "string" && payload.tool.trim() !== "") return payload.tool;
  const tool = asRecord(payload.tool);
  if (typeof tool.name === "string" && tool.name.trim() !== "") return tool.name;
  if (typeof payload.action === "string" && payload.action.trim() !== "") return payload.action;
  return "unknown";
}

/** Raw target string, or "" when the event carries no target. */
export function targetOfEvent(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.target === "string") return payload.target;
  const tool = asRecord(payload.tool);
  if (typeof tool.target === "string") return tool.target;
  if (typeof payload.targetUrl === "string") return payload.targetUrl;
  return "";
}
/**
 * Agent dependency graph — deterministic, derived from the telemetry
 * stream only. No graph library is used: layout and rendering are
 * hand-rolled SVG in src/components/dependency-graph-view.tsx, because
 * the graph is small (agents + tools from one in-memory stream) and the
 * layout is a fixed layered layout, not a force simulation. Adding a
 * graph library would buy nothing the SVG cannot do.
 *
 * What counts as an edge — and what does not:
 *
 * - agent -> tool ("uses-tool"): the agent posted a `tool.invocation`
 *   or `tool.decision` event naming that tool. Counted, with first/last
 *   seen and the example event type. This is the only edge a tool call
 *   ever creates.
 * - agent -> agent ("handoff"): the telemetry actually shows one agent
 *   invoking, delegating to, or handing off to another. See
 *   HANDOFF_EVENT_TYPES / AGENT_TOOL_NAMES below and the evidence
 *   fields on the edge. A handoff edge is never inferred from two
 *   agents using the same tool: shared tool use produces one shared
 *   tool node with two uses-tool edges, and no agent-to-agent edge.
 *   Two agents calling the same tool are independent; the graph says
 *   so by construction.
 * - No other edge kind exists. In particular there is no edge from
 *   co-occurrence in a time window, from a shared target, or from a
 *   shared session id: none of those is an invocation, and inventing
 *   one would turn a coincidence into a claimed dependency.
 *
 * Handoff evidence shapes (all read from the event payload; the caller
 * is always `payload.agentId` or `payload.agent.id`):
 *
 * - An event whose eventType is one of HANDOFF_EVENT_TYPES, e.g.
 *   `{ eventType: "agent.handoff", payload: { agentId: "a",
 *   targetAgentId: "b" } }`.
 * - A `tool.invocation` / `tool.decision` event whose tool name is one
 *   of AGENT_TOOL_NAMES (e.g. `agent.invoke`, `delegate`, `handoff`)
 *   and whose payload names the target agent in one of the
 *   TARGET_AGENT_FIELDS (e.g. `targetAgentId`, `delegateTo`).
 * - The same tool-name case with the target in `payload.target` or
 *   `payload.tool.target`: accepted ONLY when the string exactly
 *   matches an agent id already known from the stream or the agent
 *   registry, because a bare target string is otherwise a tool target
 *   (a URL, a path), not an agent.
 * - A handoff to the caller itself is dropped, not drawn as a
 *   self-loop: an agent invoking itself is not a dependency.
 *
 * The free-model proposal in
 * ~/workspace/aagate-openrouter-10-improvements-2026-11-28.md item #10
 * (cytoscape.js, nodes = tools, edges = caller->callee frequencies,
 * "selecting agent-42 shows http.fetch -> json.parse -> eval as
 * highest-weight path (weight 0.87)") was NOT followed: no tool-call
 * chain in the telemetry names a callee tool, so a tool->tool edge
 * would be invented, and the 0.87 weight was never measured. Tool
 * nodes here have no outgoing edges; the chain an operator actually
 * needs is agent -> tool and agent -> agent, both evidenced.
 *
 * Node status is live, not invented: risk score and status come from
 * the telemetry-derived agent store, quarantine state from the kill
 * switch store, baseline state and drift counts from the baseline
 * profiler, and active prompt-injection flag counts from the
 * prompt-injection scan. An agent with no enrichment source reports
 * null / zero for that field, never a guessed value.
 */

// ---------------------------------------------------------------------------
// Handoff evidence
// ---------------------------------------------------------------------------

/** Event types that are themselves an agent invoking another agent. */
export const HANDOFF_EVENT_TYPES = [
  "agent.handoff",
  "agent.delegation",
  "agent.delegate",
  "agent.invoke",
  "agent.invoked",
  "agent.call",
  "agent.called",
  "agent.spawn",
  "agent.transfer",
] as const;

/**
 * Tool names that invoke another agent, used on tool.invocation /
 * tool.decision events. A tool call with any other name never creates
 * an agent-to-agent edge, however its target reads.
 */
export const AGENT_TOOL_NAMES = [
  "agent.invoke",
  "agent.call",
  "agent.delegate",
  "agent.delegation",
  "agent.handoff",
  "agent.transfer",
  "delegate",
  "handoff",
  "invoke_agent",
  "call_agent",
  "invoke-agent",
  "call-agent",
  "spawn_agent",
] as const;

/** Payload fields that name the target agent of a handoff, in order. */
export const TARGET_AGENT_FIELDS = [
  "targetAgentId",
  "calledAgentId",
  "delegateTo",
  "handoffTo",
  "invokedAgentId",
  "targetAgent",
  "calleeAgentId",
  "invokedAgent",
] as const;

const TOOL_EVENT_TYPES = new Set(["tool.invocation", "tool.decision"]);

// ---------------------------------------------------------------------------
// Graph types
// ---------------------------------------------------------------------------

export type AgentNodeStatus = {
  /** Display name; the agent id when no name is known. */
  name: string;
  /** Risk score from the telemetry-derived agent store, null when unknown. */
  riskScore: number | null;
  /** Status from the telemetry-derived agent store, null when unknown. */
  status: string | null;
  quarantined: boolean;
  /** Baseline profiler state, null when the agent has no baseline. */
  baselineState: "learning" | "active" | null;
  /** Active (unacknowledged) baseline drift flags for the agent. */
  driftFlagCount: number;
  /** Active (undismissed) prompt-injection flags for the agent. */
  injectionFlagCount: number;
};

export type GraphNode =
  | ({
      id: string;
      kind: "agent";
      /** Agent id; the label is the agent name. */
      label: string;
      agentId: string;
    } & AgentNodeStatus)
  | {
      id: string;
      kind: "tool";
      label: string;
      tool: string;
      /** Total tool.invocation / tool.decision events naming this tool. */
      callCount: number;
      /** Agents that called this tool, sorted. */
      agentIds: string[];
      /** Events for this tool whose gateway decision was "deny". */
      deniedCount: number;
    };

export type GraphEdgeKind = "uses-tool" | "handoff";

export type GraphEdge = {
  id: string;
  from: string;
  to: string;
  kind: GraphEdgeKind;
  /** Events evidencing this edge. */
  count: number;
  firstSeen: string;
  lastSeen: string;
  /** Event type of the first-seen evidencing event. */
  exampleEventType: string;
  /** Timestamp of the first-seen evidencing event. */
  exampleTimestamp: string;
};

export type DependencyGraph = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  counts: {
    agents: number;
    tools: number;
    handoffEdges: number;
    toolEdges: number;
  };
};

/** Live enrichment for one agent; every field is optional. */
export type AgentEnrichment = {
  name?: string;
  riskScore?: number | null;
  status?: string | null;
  quarantined?: boolean;
  baselineState?: "learning" | "active" | null;
  driftFlagCount?: number;
  injectionFlagCount?: number;
};

// ---------------------------------------------------------------------------
// Pure builder: events (+ optional enrichment) -> graph
// ---------------------------------------------------------------------------

function targetAgentOfHandoff(
  event: TelemetryEvent,
  knownAgentIds: Set<string>
): string | null {
  const payload = event.payload as Record<string, unknown>;
  // Explicit id fields: accepted as-is; the target agent becomes a
  // node even if it never appears elsewhere in the stream.
  for (const field of TARGET_AGENT_FIELDS) {
    const value = payload[field];
    if (typeof value === "string" && value.trim() !== "") return value;
    const nested = asRecord(value);
    if (typeof nested.id === "string" && nested.id.trim() !== "") return nested.id;
  }
  const targetAgent = asRecord(payload.targetAgent);
  if (typeof targetAgent.id === "string" && targetAgent.id.trim() !== "") {
    return targetAgent.id;
  }
  // Ambiguous target strings: only when they exactly match a known
  // agent id. A URL or a file path never becomes an agent this way.
  const target = targetOfEvent(event);
  if (target !== "" && knownAgentIds.has(target)) return target;
  return null;
}

/**
 * Is this event evidence that its caller agent invoked another agent?
 * Returns the target agent id, or null. A tool call with a
 * non-agent tool name never qualifies, whatever its payload carries.
 */
export function handoffTargetOf(
  event: TelemetryEvent,
  knownAgentIds: Set<string>
): string | null {
  const caller = agentIdOfEvent(event);
  if (caller === "unknown") return null;
  const isHandoffEvent = (HANDOFF_EVENT_TYPES as readonly string[]).includes(
    event.eventType
  );
  const isAgentToolCall =
    TOOL_EVENT_TYPES.has(event.eventType) &&
    (AGENT_TOOL_NAMES as readonly string[]).includes(toolNameOfEvent(event));
  if (!isHandoffEvent && !isAgentToolCall) return null;
  const target = targetAgentOfHandoff(event, knownAgentIds);
  if (!target || target === caller) return null;
  return target;
}

type EdgeAccumulator = {
  count: number;
  firstSeen: string;
  lastSeen: string;
  exampleEventType: string;
};

function accumulateEdge(
  edges: Map<string, EdgeAccumulator>,
  key: string,
  event: TelemetryEvent
): void {
  const timeMs = new Date(event.timestamp).getTime();
  const existing = edges.get(key);
  if (!existing) {
    edges.set(key, {
      count: 1,
      firstSeen: event.timestamp,
      lastSeen: event.timestamp,
      exampleEventType: event.eventType,
    });
    return;
  }
  existing.count += 1;
  if (Number.isFinite(timeMs)) {
    if (new Date(existing.firstSeen).getTime() > timeMs) {
      existing.firstSeen = event.timestamp;
      existing.exampleEventType = event.eventType;
    }
    if (new Date(existing.lastSeen).getTime() < timeMs) {
      existing.lastSeen = event.timestamp;
    }
  }
}

export function buildDependencyGraph(
  events: TelemetryEvent[],
  enrichment: Map<string, AgentEnrichment> = new Map()
): DependencyGraph {
  // Known agent ids: every caller in the stream, every registered /
  // enriched agent, and every agent named in an agent.registered
  // payload. Ambiguous target strings match against this set only.
  const knownAgentIds = new Set<string>(enrichment.keys());
  const registeredNames = new Map<string, string>();
  for (const event of events) {
    const caller = agentIdOfEvent(event);
    if (caller !== "unknown") knownAgentIds.add(caller);
    if (event.eventType === "agent.registered") {
      const agent = asRecord(event.payload.agent);
      if (typeof agent.id === "string") {
        knownAgentIds.add(agent.id);
        if (typeof agent.name === "string" && agent.name.trim() !== "") {
          registeredNames.set(agent.id, agent.name);
        }
      }
    }
  }

  const handoffEdges = new Map<string, EdgeAccumulator>();
  const toolEdges = new Map<string, EdgeAccumulator>();
  const toolCallCounts = new Map<string, number>();
  const toolAgentIds = new Map<string, Set<string>>();
  const toolDeniedCounts = new Map<string, number>();
  const handoffTargets = new Set<string>();

  for (const event of events) {
    const caller = agentIdOfEvent(event);
    if (caller === "unknown") continue;

    const target = handoffTargetOf(event, knownAgentIds);
    if (target) {
      handoffTargets.add(target);
      accumulateEdge(handoffEdges, `${caller}\n${target}`, event);
    }

    if (TOOL_EVENT_TYPES.has(event.eventType)) {
      const tool = toolNameOfEvent(event);
      toolCallCounts.set(tool, (toolCallCounts.get(tool) ?? 0) + 1);
      const agents = toolAgentIds.get(tool) ?? new Set<string>();
      agents.add(caller);
      toolAgentIds.set(tool, agents);
      const payload = event.payload as Record<string, unknown>;
      const decision =
        payload.decision ?? asRecord(payload.policy).decision;
      if (decision === "deny") {
        toolDeniedCounts.set(tool, (toolDeniedCounts.get(tool) ?? 0) + 1);
      }
      accumulateEdge(toolEdges, `${caller}\n${tool}`, event);
    }
  }

  const agentIds = new Set<string>([...knownAgentIds, ...handoffTargets]);
  // Agents that appear only as enrichment keys with no telemetry are
  // not nodes: the graph is derived from the stream, and an agent with
  // no event in it has no evidenced place in the graph.
  const nodes: GraphNode[] = [];
  for (const agentId of Array.from(agentIds).sort()) {
    const info = enrichment.get(agentId);
    nodes.push({
      id: `agent:${agentId}`,
      kind: "agent",
      label: info?.name ?? registeredNames.get(agentId) ?? agentId,
      agentId,
      name: info?.name ?? registeredNames.get(agentId) ?? agentId,
      riskScore: info?.riskScore ?? null,
      status: info?.status ?? null,
      quarantined: info?.quarantined ?? false,
      baselineState: info?.baselineState ?? null,
      driftFlagCount: info?.driftFlagCount ?? 0,
      injectionFlagCount: info?.injectionFlagCount ?? 0,
    });
  }
  for (const tool of Array.from(toolCallCounts.keys()).sort()) {
    nodes.push({
      id: `tool:${tool}`,
      kind: "tool",
      label: tool,
      tool,
      callCount: toolCallCounts.get(tool) ?? 0,
      agentIds: Array.from(toolAgentIds.get(tool) ?? []).sort(),
      deniedCount: toolDeniedCounts.get(tool) ?? 0,
    });
  }

  const edges: GraphEdge[] = [];
  for (const [key, acc] of handoffEdges) {
    const [from, to] = key.split("\n");
    edges.push({
      id: `handoff:${from}->${to}`,
      from: `agent:${from}`,
      to: `agent:${to}`,
      kind: "handoff",
      count: acc.count,
      firstSeen: acc.firstSeen,
      lastSeen: acc.lastSeen,
      exampleEventType: acc.exampleEventType,
      exampleTimestamp: acc.firstSeen,
    });
  }
  for (const [key, acc] of toolEdges) {
    const [from, tool] = key.split("\n");
    edges.push({
      id: `uses-tool:${from}->${tool}`,
      from: `agent:${from}`,
      to: `tool:${tool}`,
      kind: "uses-tool",
      count: acc.count,
      firstSeen: acc.firstSeen,
      lastSeen: acc.lastSeen,
      exampleEventType: acc.exampleEventType,
      exampleTimestamp: acc.firstSeen,
    });
  }
  edges.sort((a, b) =>
    a.from.localeCompare(b.from) ||
    a.to.localeCompare(b.to) ||
    a.kind.localeCompare(b.kind)
  );

  return {
    nodes,
    edges,
    counts: {
      agents: nodes.filter((n) => n.kind === "agent").length,
      tools: nodes.filter((n) => n.kind === "tool").length,
      handoffEdges: handoffEdges.size,
      toolEdges: toolEdges.size,
    },
  };
}

// ---------------------------------------------------------------------------
// Blast radius: everything downstream of a node, following directed edges.
// ---------------------------------------------------------------------------

export type BlastRadius = {
  /** Node the blast radius was computed from. */
  from: string;
  /** Every reachable node id, including the start node, in BFS order. */
  nodeIds: string[];
  agentIds: string[];
  toolIds: string[];
  /** Edges inside the reachable set, in graph order. */
  edgeIds: string[];
};

/**
 * Breadth-first downstream reachability. Cycles terminate: a visited
 * node is never enqueued twice, so an A -> B -> A loop ends after two
 * visits. Tools are sinks (they have no outgoing edges in this graph),
 * so a blast radius through a tool stops at the tool.
 */
export function computeBlastRadius(
  graph: DependencyGraph,
  from: string
): BlastRadius | null {
  const start =
    graph.nodes.find((n) => n.id === from)?.id ??
    graph.nodes.find((n) => n.id === `agent:${from}`)?.id ??
    null;
  if (!start) return null;

  const outgoing = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.from) ?? [];
    list.push(edge);
    outgoing.set(edge.from, list);
  }

  const visited = new Set<string>([start]);
  const queue = [start];
  const edgeIds: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const edge of outgoing.get(current) ?? []) {
      edgeIds.push(edge.id);
      if (!visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
      }
    }
  }

  // BFS order for the node list, so the start node comes first.
  const bfsOrder: string[] = [start];
  const seenInOrder = new Set<string>([start]);
  const orderQueue = [start];
  while (orderQueue.length > 0) {
    const current = orderQueue.shift() as string;
    for (const edge of outgoing.get(current) ?? []) {
      if (!seenInOrder.has(edge.to)) {
        seenInOrder.add(edge.to);
        bfsOrder.push(edge.to);
        orderQueue.push(edge.to);
      }
    }
  }

  return {
    from: start,
    nodeIds: bfsOrder,
    agentIds: bfsOrder.filter((id) => id.startsWith("agent:")),
    toolIds: bfsOrder.filter((id) => id.startsWith("tool:")),
    edgeIds: graph.edges.filter((e) => edgeIds.includes(e.id)).map((e) => e.id),
  };
}
