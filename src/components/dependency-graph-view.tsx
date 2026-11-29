"use client";

import { useMemo, useRef, useState } from "react";
import {
  computeBlastRadius,
  type DependencyGraph,
  type GraphNode,
} from "@/lib/dependency-graph";
import { QuarantineControls } from "@/components/quarantine-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export type QuarantineState = {
  reason: string;
  activatedAt: string;
} | null;

// ---------------------------------------------------------------------------
// Deterministic layered layout (no graph library, no force simulation).
// Depth: an agent with no incoming handoff edge sits at depth 0; any
// other agent sits one past its deepest handoff predecessor. The
// relaxation runs at most N passes, so an A -> B -> A cycle cannot loop
// forever — depths just stop growing. A tool sits one past its deepest
// calling agent. Position inside a layer is alphabetical by node id,
// so the same graph always renders the same picture.
// ---------------------------------------------------------------------------

const LAYER_WIDTH = 300;
const ROW_HEIGHT = 84;
const NODE_WIDTH = 200;
const NODE_HEIGHT = 56;

type PositionedNode = GraphNode & { x: number; y: number; depth: number };

function layoutGraph(graph: DependencyGraph): PositionedNode[] {
  const depths = new Map<string, number>(graph.nodes.map((n) => [n.id, 0]));
  const handoffEdges = graph.edges.filter((e) => e.kind === "handoff");
  for (let pass = 0; pass < graph.nodes.length; pass++) {
    let changed = false;
    for (const edge of handoffEdges) {
      const next = (depths.get(edge.from) ?? 0) + 1;
      if (next > (depths.get(edge.to) ?? 0)) {
        depths.set(edge.to, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  for (const edge of graph.edges.filter((e) => e.kind === "uses-tool")) {
    const next = (depths.get(edge.from) ?? 0) + 1;
    if (next > (depths.get(edge.to) ?? 0)) depths.set(edge.to, next);
  }

  const layers = new Map<number, PositionedNode[]>();
  const positioned: PositionedNode[] = graph.nodes.map((node) => {
    const depth = depths.get(node.id) ?? 0;
    const placed = { ...node, depth, x: 0, y: 0 };
    const layer = layers.get(depth) ?? [];
    layer.push(placed);
    layers.set(depth, layer);
    return placed;
  });
  for (const layer of layers.values()) {
    layer.sort((a, b) => a.id.localeCompare(b.id));
    layer.forEach((node, index) => {
      node.x = 30 + node.depth * LAYER_WIDTH;
      node.y = 30 + index * ROW_HEIGHT;
    });
  }
  return positioned;
}

function nodeSubtitle(node: GraphNode): string {
  if (node.kind === "agent") {
    const parts: string[] = [];
    if (node.riskScore !== null) parts.push(`risk ${node.riskScore}`);
    if (node.status) parts.push(node.status);
    if (node.quarantined) parts.push("quarantined");
    return parts.join(" · ") || node.agentId;
  }
  return `${node.callCount} call${node.callCount === 1 ? "" : "s"}${
    node.deniedCount > 0 ? ` · ${node.deniedCount} denied` : ""
  }`;
}

export function DependencyGraphView({
  graph,
  quarantines = {},
  defaultSelected = null,
  defaultBlastRadius = false,
}: {
  graph: DependencyGraph;
  quarantines?: Record<string, QuarantineState>;
  defaultSelected?: string | null;
  defaultBlastRadius?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(defaultSelected);
  const [blastRadiusOn, setBlastRadiusOn] = useState(defaultBlastRadius);
  const [filter, setFilter] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "agent" | "tool">("all");
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  const positioned = useMemo(() => layoutGraph(graph), [graph]);
  const byId = useMemo(
    () => new Map(positioned.map((n) => [n.id, n])),
    [positioned]
  );
  const selected = selectedId ? byId.get(selectedId) ?? null : null;

  const blastRadius = useMemo(() => {
    if (!blastRadiusOn || !selected || selected.kind !== "agent") return null;
    return computeBlastRadius(graph, selected.id);
  }, [blastRadiusOn, selected, graph]);

  // Neighborhood of the selection: the node plus its direct neighbours
  // in either direction. With blast radius on, the highlighted set is
  // the downstream set instead.
  const highlighted = useMemo(() => {
    if (blastRadius) return new Set(blastRadius.nodeIds);
    if (!selected) return null;
    const set = new Set<string>([selected.id]);
    for (const edge of graph.edges) {
      if (edge.from === selected.id) set.add(edge.to);
      if (edge.to === selected.id) set.add(edge.from);
    }
    return set;
  }, [blastRadius, selected, graph]);

  const matchesFilter = (node: GraphNode): boolean => {
    if (kindFilter !== "all" && node.kind !== kindFilter) return false;
    if (filter.trim() === "") return true;
    const q = filter.trim().toLowerCase();
    return (
      node.label.toLowerCase().includes(q) ||
      node.id.toLowerCase().includes(q)
    );
  };

  const maxDepth = positioned.reduce((m, n) => Math.max(m, n.depth), 0);
  const maxLayer = Math.max(
    1,
    ...Array.from(
      positioned
        .reduce((layers, n) => {
          layers.set(n.depth, (layers.get(n.depth) ?? 0) + 1);
          return layers;
        }, new Map<number, number>())
        .values()
    )
  );
  const svgWidth = 60 + (maxDepth + 1) * LAYER_WIDTH;
  const svgHeight = 60 + maxLayer * ROW_HEIGHT;

  const selectedEdges = selected
    ? graph.edges.filter((e) => e.from === selected.id || e.to === selected.id)
    : [];
  const downstreamNodes = blastRadius
    ? blastRadius.nodeIds
        .map((id) => byId.get(id))
        .filter((n): n is PositionedNode => n !== undefined && n.id !== selected?.id)
    : [];

  if (graph.nodes.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No telemetry yet. Register an agent with the SDK and send a
        heartbeat or a tool call — the graph builds itself from the
        telemetry stream as events arrive.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-4">
        <div className="space-y-2">
          <Label htmlFor="graph-filter">Filter by agent or tool</Label>
          <Input
            id="graph-filter"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="e.g. report-summarizer"
            className="w-64"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="graph-kind">Show</Label>
          <select
            id="graph-kind"
            value={kindFilter}
            onChange={(e) =>
              setKindFilter(e.target.value as "all" | "agent" | "tool")
            }
            className="rounded-md border bg-background px-3 py-2 text-sm h-10"
          >
            <option value="all">Agents and tools</option>
            <option value="agent">Agents only</option>
            <option value="tool">Tools only</option>
          </select>
        </div>
        <div className="space-y-2">
          <Label>Zoom</Label>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setScale((s) => Math.max(0.5, +(s - 0.25).toFixed(2)))}
            >
              −
            </Button>
            <Button variant="outline" size="sm" onClick={() => { setScale(1); setPan({ x: 0, y: 0 }); }}>
              Reset
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setScale((s) => Math.min(2, +(s + 0.25).toFixed(2)))}
            >
              +
            </Button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">
          Drag to pan. Click a node to focus its neighborhood and see its
          details.
        </p>
      </div>

      <div className="overflow-auto rounded-md border">
        <svg
          width={svgWidth}
          height={svgHeight}
          role="img"
          aria-label="Agent dependency graph"
          style={{ cursor: "grab", touchAction: "none" }}
          onPointerDown={(e) => {
            (e.target as Element).setPointerCapture?.(e.pointerId);
            dragRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag) return;
            setPan({ x: drag.panX + (e.clientX - drag.x), y: drag.panY + (e.clientY - drag.y) });
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
        >
          <defs>
            <marker id="arrow-tool" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#94a3b8" />
            </marker>
            <marker id="arrow-handoff" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#ea580c" />
            </marker>
          </defs>
          <g transform={`translate(${pan.x},${pan.y}) scale(${scale})`}>
            {graph.edges.map((edge) => {
              const from = byId.get(edge.from);
              const to = byId.get(edge.to);
              if (!from || !to) return null;
              if (!matchesFilter(from) || !matchesFilter(to)) return null;
              const dimmed =
                highlighted !== null &&
                !(highlighted.has(edge.from) && highlighted.has(edge.to));
              const inBlast =
                blastRadius !== null && blastRadius.edgeIds.includes(edge.id);
              return (
                <g key={edge.id} opacity={dimmed ? 0.15 : 1}>
                  <line
                    x1={from.x + NODE_WIDTH}
                    y1={from.y + NODE_HEIGHT / 2}
                    x2={to.x}
                    y2={to.y + NODE_HEIGHT / 2}
                    stroke={edge.kind === "handoff" ? "#ea580c" : "#94a3b8"}
                    strokeWidth={inBlast ? 3 : edge.kind === "handoff" ? 2 : 1.5}
                  />
                  <title>
                    {`${from.label} → ${to.label} (${edge.kind}, ${edge.count} event${edge.count === 1 ? "" : "s"}, last ${edge.lastSeen})`}
                  </title>
                </g>
              );
            })}
            {positioned.map((node) => {
              if (!matchesFilter(node)) return null;
              const dimmed = highlighted !== null && !highlighted.has(node.id);
              const isSelected = selected?.id === node.id;
              const inBlast = blastRadius !== null && blastRadius.nodeIds.includes(node.id);
              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x},${node.y})`}
                  opacity={dimmed ? 0.25 : 1}
                  onClick={() => setSelectedId(node.id)}
                  style={{ cursor: "pointer" }}
                >
                  <rect
                    width={NODE_WIDTH}
                    height={NODE_HEIGHT}
                    rx={8}
                    fill={node.kind === "agent" ? (node.quarantined ? "#fee2e2" : "#dbeafe") : "#f1f5f9"}
                    stroke={isSelected ? "#2563eb" : inBlast ? "#ea580c" : "#94a3b8"}
                    strokeWidth={isSelected || inBlast ? 3 : 1.5}
                  />
                  <text x={12} y={22} fontSize={13} fontWeight={600} fill="#0f172a">
                    {node.label.length > 26 ? `${node.label.slice(0, 25)}…` : node.label}
                  </text>
                  <text x={12} y={42} fontSize={11} fill="#475569">
                    {node.kind === "agent" ? "agent" : "tool"} ·{" "}
                    {nodeSubtitle(node).length > 30
                      ? `${nodeSubtitle(node).slice(0, 29)}…`
                      : nodeSubtitle(node)}
                  </text>
                  <title>{`${node.label} (${node.kind}) — ${nodeSubtitle(node)}`}</title>
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      <p className="text-sm text-muted-foreground">
        {graph.counts.agents} agent{graph.counts.agents === 1 ? "" : "s"} ·{" "}
        {graph.counts.tools} tool{graph.counts.tools === 1 ? "" : "s"} ·{" "}
        {graph.counts.handoffEdges} handoff edge{graph.counts.handoffEdges === 1 ? "" : "s"} ·{" "}
        {graph.counts.toolEdges} tool-use edge{graph.counts.toolEdges === 1 ? "" : "s"}. Orange
        edges are handoffs (one agent invoking another); grey edges are
        tool use. Shared tools appear once, with one edge per agent that
        uses them — never as an agent-to-agent edge.
      </p>

      {selected && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              {selected.label}{" "}
              <Badge variant="outline">{selected.kind}</Badge>{" "}
              {selected.kind === "agent" && selected.quarantined && (
                <Badge variant="destructive">Quarantined</Badge>
              )}
            </CardTitle>
            <CardDescription>
              {selected.kind === "agent"
                ? `Agent ${selected.agentId}`
                : `Tool ${selected.tool} — used by ${selected.agentIds.length} agent${selected.agentIds.length === 1 ? "" : "s"}`}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {selected.kind === "agent" ? (
              <>
                <div className="grid gap-2 text-sm md:grid-cols-2">
                  <p>Risk score: {selected.riskScore === null ? "—" : selected.riskScore}</p>
                  <p>Status: {selected.status ?? "—"}</p>
                  <p>
                    Baseline: {selected.baselineState ?? "—"}
                    {selected.driftFlagCount > 0 ? ` · ${selected.driftFlagCount} active drift flag${selected.driftFlagCount === 1 ? "" : "s"}` : ""}
                  </p>
                  <p>
                    Prompt injection: {selected.injectionFlagCount} active flag{selected.injectionFlagCount === 1 ? "" : "s"}
                  </p>
                  <p>
                    Tools used: {graph.edges.filter((e) => e.from === selected.id && e.kind === "uses-tool").length}
                  </p>
                  <p>
                    Handoffs out: {graph.edges.filter((e) => e.from === selected.id && e.kind === "handoff").length} ·{" "}
                    Handoffs in: {graph.edges.filter((e) => e.to === selected.id && e.kind === "handoff").length}
                  </p>
                </div>
                {selectedEdges.length > 0 && (
                  <div>
                    <p className="text-sm font-medium">Direct edges</p>
                    <ul className="mt-1 space-y-1 text-sm text-muted-foreground">
                      {selectedEdges.map((edge) => (
                        <li key={edge.id}>
                          {edge.from === selected.id ? "→" : "←"}{" "}
                          {byId.get(edge.from === selected.id ? edge.to : edge.from)?.label ?? edge.to}{" "}
                          ({edge.kind}, {edge.count} event{edge.count === 1 ? "" : "s"}, last{" "}
                          {new Date(edge.lastSeen).toLocaleString()})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant={blastRadiusOn ? "default" : "outline"}
                    onClick={() => setBlastRadiusOn((v) => !v)}
                  >
                    {blastRadiusOn ? "Hide blast radius" : "Show blast radius"}
                  </Button>
                  <span className="text-sm text-muted-foreground">
                    What breaks if this agent is quarantined — everything
                    reachable downstream of it.
                  </span>
                </div>
                {blastRadius && (
                  <div>
                    <p className="text-sm font-medium">
                      Blast radius: {blastRadius.agentIds.length} agent{blastRadius.agentIds.length === 1 ? "" : "s"} ·{" "}
                      {blastRadius.toolIds.length} tool{blastRadius.toolIds.length === 1 ? "" : "s"} downstream
                    </p>
                    {downstreamNodes.length === 0 ? (
                      <p className="mt-1 text-sm text-muted-foreground">
                        Nothing downstream: no other agent is invoked by this
                        agent, and its tools are used by no one else through it.
                      </p>
                    ) : (
                      <ul className="mt-1 space-y-1 text-sm text-muted-foreground">
                        {downstreamNodes.map((node) => (
                          <li key={node.id}>
                            {node.kind} — {node.label}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                <div>
                  <p className="mb-2 text-sm font-medium">Quarantine</p>
                  <QuarantineControls
                    agentId={selected.agentId}
                    agentName={selected.label}
                    quarantine={quarantines[selected.agentId] ?? null}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="grid gap-2 text-sm md:grid-cols-2">
                  <p>Calls: {selected.callCount}</p>
                  <p>Denied by the gateway: {selected.deniedCount}</p>
                </div>
                <div>
                  <p className="text-sm font-medium">Agents using this tool</p>
                  <ul className="mt-1 space-y-1 text-sm text-muted-foreground">
                    {selected.agentIds.map((agentId) => (
                      <li key={agentId}>
                        <a className="underline" href={`/agent/${agentId}`}>
                          {byId.get(`agent:${agentId}`)?.label ?? agentId}
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
