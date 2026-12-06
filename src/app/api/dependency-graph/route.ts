import { NextResponse } from "next/server";

import { computeBlastRadius } from "@/lib/dependency-graph";
import { getDependencyGraph } from "@/lib/dependency-graph-server";

/**
 * GET /api/dependency-graph — the single source of truth for the graph.
 * The page at /dependency-graph and any future consumer read this route
 * (the page itself renders from getDependencyGraph directly, so the
 * server-rendered tables never depend on a fetch).
 *
 * Query params:
 * - agentId: also include the blast radius downstream of that agent
 *   (bare agent id, e.g. ?agentId=report-summarizer). 404 when the
 *   agent has no node in the graph.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const agentId = url.searchParams.get("agentId");

  const graph = await getDependencyGraph();

  if (!agentId) {
    return NextResponse.json(graph);
  }

  const blastRadius = computeBlastRadius(graph, agentId);
  if (!blastRadius) {
    return NextResponse.json(
      { error: `Unknown agent: ${agentId}. No node in the dependency graph.` },
      { status: 404 }
    );
  }
  return NextResponse.json({ ...graph, blastRadius });
}
