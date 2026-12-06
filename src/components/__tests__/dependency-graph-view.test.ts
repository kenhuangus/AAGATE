import * as React from "react";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DependencyGraphView } from "@/components/dependency-graph-view";
import {
  buildDependencyGraph,
  type DependencyGraph,
  type TelemetryEvent,
} from "@/lib/dependency-graph";

// The component uses Next's automatic JSX runtime, but vitest's esbuild
// compiles its JSX with the classic runtime (React.createElement). Point
// the global at React so the compiled component resolves it; the
// component itself stays idiomatic and is not changed for the test.
(globalThis as { React?: typeof React }).React = React;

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
const T3 = "2026-11-29T10:03:00.000Z";

function fixtureGraph(): DependencyGraph {
  return buildDependencyGraph(
    [
      event("tool.invocation", T0, { agentId: "agent-a", tool: "web_search", target: "https://example.com" }),
      event("tool.invocation", T1, { agentId: "agent-b", tool: "web_search", target: "https://example.com" }),
      event("agent.handoff", T2, { agentId: "agent-a", targetAgentId: "agent-b" }),
      event("tool.invocation", T3, { agentId: "agent-b", tool: "file_write", target: "/tmp/out.txt" }),
    ],
    new Map([
      ["agent-a", { name: "Janus", riskScore: 42, status: "Warning", baselineState: "active", driftFlagCount: 1, injectionFlagCount: 0 }],
      ["agent-b", { name: "Sentinel", riskScore: 10, status: "Online" }],
    ])
  );
}

function render(props: {
  graph: DependencyGraph;
  defaultSelected?: string | null;
  defaultBlastRadius?: boolean;
}) {
  // renderToString inserts <!-- --> between text and expressions
  // ("Calls: <!-- -->2"); strip those so assertions read the text a
  // user sees.
  return renderToString(
    createElement(DependencyGraphView, {
      graph: props.graph,
      quarantines: {},
      defaultSelected: props.defaultSelected ?? null,
      defaultBlastRadius: props.defaultBlastRadius ?? false,
    })
  ).replace(/<!-- -->/g, "");
}

describe("DependencyGraphView empty state", () => {
  it("renders the empty state, never a blank page", () => {
    const html = render({ graph: buildDependencyGraph([]) });
    expect(html).toContain("No telemetry yet");
    expect(html).not.toContain("<svg");
  });
});

describe("DependencyGraphView graph rendering", () => {
  it("renders the SVG with agent and tool node labels and the counts line", () => {
    const html = render({ graph: fixtureGraph() });
    expect(html).toContain('aria-label="Agent dependency graph"');
    expect(html).toContain("Janus");
    expect(html).toContain("Sentinel");
    expect(html).toContain("web_search");
    expect(html).toContain("file_write");
    expect(html).toContain("2 agents");
    expect(html).toContain("2 tools");
    expect(html).toContain("1 handoff edge");
    expect(html).toContain("3 tool-use edges");
  });

  it("states the shared-tool rule in the legend text", () => {
    const html = render({ graph: fixtureGraph() });
    expect(html).toContain("Shared tools appear once");
    expect(html).toContain("never as an agent-to-agent edge");
  });

  it("renders zoom controls and the filter input", () => {
    const html = render({ graph: fixtureGraph() });
    expect(html).toContain("Filter by agent or tool");
    expect(html).toContain("Drag to pan");
    expect(html).toContain("Reset");
  });
});

describe("DependencyGraphView node detail", () => {
  it("shows an agent's live status when selected", () => {
    const html = render({ graph: fixtureGraph(), defaultSelected: "agent:agent-a" });
    expect(html).toContain("Risk score: 42");
    expect(html).toContain("Status: Warning");
    expect(html).toContain("Baseline: active");
    expect(html).toContain("1 active drift flag");
    expect(html).toContain("Show blast radius");
    expect(html).toContain("Quarantine agent");
    expect(html).toContain("Reason for quarantine");
  });

  it("shows a tool's callers when a tool node is selected", () => {
    const html = render({ graph: fixtureGraph(), defaultSelected: "tool:web_search" });
    expect(html).toContain("Agents using this tool");
    expect(html).toContain("Janus");
    expect(html).toContain("Sentinel");
    expect(html).toContain("Calls: 2");
  });

  it("shows the blast radius list when blast radius is on for an agent", () => {
    const html = render({
      graph: fixtureGraph(),
      defaultSelected: "agent:agent-a",
      defaultBlastRadius: true,
    });
    expect(html).toContain("Blast radius:");
    expect(html).toContain("Hide blast radius");
    // Downstream of Janus: Sentinel and its tool file_write. Janus's
    // own tool web_search is upstream of the handoff, not downstream.
    expect(html).toContain("Sentinel");
    expect(html).toContain("file_write");
  });
});
