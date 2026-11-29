import Link from "next/link";
import { getDependencyGraph } from "@/lib/dependency-graph-server";

/**
 * The graph is live telemetry: it must render on every request, not
 * once at build time. Without this the page would prerender static
 * with the empty build-time stream and never show new agents.
 */
export const dynamic = "force-dynamic";
import { listKillSwitches } from "@/lib/killswitch";
import { DependencyGraphView } from "@/components/dependency-graph-view";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

/**
 * /dependency-graph — server-rendered page. The node and edge tables
 * below are rendered on the server from the same graph the interactive
 * SVG uses, so the page is never blank: with no telemetry it states
 * that plainly, and with JavaScript off the tables still carry the
 * whole graph. The SVG is the interactive layer on top, not the data.
 */
export default async function DependencyGraphPage() {
  const graph = await getDependencyGraph();
  const killSwitches = await listKillSwitches();
  const quarantines: Record<string, { reason: string; activatedAt: string }> = {};
  for (const entry of killSwitches) {
    quarantines[entry.agentId] = { reason: entry.reason, activatedAt: entry.activatedAt };
  }

  const agents = graph.nodes.filter((n) => n.kind === "agent");
  const tools = graph.nodes.filter((n) => n.kind === "tool");
  const handoffEdges = graph.edges.filter((e) => e.kind === "handoff");
  const toolEdges = graph.edges.filter((e) => e.kind === "uses-tool");
  const nodeLabel = (id: string) =>
    graph.nodes.find((n) => n.id === id)?.label ?? id;

  return (
    <>
      <PageHeader
        title="Dependency Graph"
        description="Agents, the tools they call, and the agents they invoke — built only from the telemetry stream."
      />
      <div className="space-y-6">
        <div className="grid gap-4 md:grid-cols-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Agents</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{graph.counts.agents}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Tools</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{graph.counts.tools}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Handoff edges</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{graph.counts.handoffEdges}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Tool-use edges</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{graph.counts.toolEdges}</p>
            </CardContent>
          </Card>
        </div>

        <p className="text-sm text-muted-foreground">
          An agent-to-agent edge exists only where the telemetry shows one
          agent invoking, delegating to, or handing off to another. Two
          agents using the same tool share that tool node — that is not an
          edge between them. What counts as an edge, and the exact event
          shapes, are listed in{" "}
          <Link className="underline" href="/dependency-graph#edge-rules">
            the edge rules below
          </Link>{" "}
          and in <code>src/app/dependency-graph/README.md</code>. The
          graph is derived from the in-memory telemetry stream and is lost
          on restart.
        </p>

        <DependencyGraphView graph={graph} quarantines={quarantines} />

        {graph.nodes.length === 0 ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">No telemetry yet</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-muted-foreground">
                No agents or tool calls in the telemetry stream. Register an
                agent with the SDK and send a heartbeat or a tool call — the
                graph builds itself from the telemetry stream as events
                arrive.
              </p>
            </CardContent>
          </Card>
        ) : (
          <>
            <Card id="agents">
              <CardHeader>
                <CardTitle className="text-base">Agents</CardTitle>
                <CardDescription>
                  Every agent seen in the telemetry stream, with its live status.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Agent</TableHead>
                      <TableHead>Risk</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Baseline</TableHead>
                      <TableHead>Flags</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {agents.map((node) =>
                      node.kind === "agent" ? (
                        <TableRow key={node.id}>
                          <TableCell className="font-mono text-sm">
                            <Link href={`/agent/${node.agentId}`} className="underline">
                              {node.label}
                            </Link>{" "}
                            {node.quarantined && (
                              <Badge variant="destructive">Quarantined</Badge>
                            )}
                          </TableCell>
                          <TableCell>{node.riskScore === null ? "—" : node.riskScore}</TableCell>
                          <TableCell>{node.status ?? "—"}</TableCell>
                          <TableCell>{node.baselineState ?? "—"}</TableCell>
                          <TableCell className="text-sm">
                            {node.driftFlagCount} drift · {node.injectionFlagCount} injection
                          </TableCell>
                        </TableRow>
                      ) : null
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card id="tools">
              <CardHeader>
                <CardTitle className="text-base">Tools</CardTitle>
                <CardDescription>
                  Every tool called in the telemetry stream, and which agents call it.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Tool</TableHead>
                      <TableHead>Calls</TableHead>
                      <TableHead>Denied</TableHead>
                      <TableHead>Agents using it</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {tools.map((node) =>
                      node.kind === "tool" ? (
                        <TableRow key={node.id}>
                          <TableCell className="font-mono text-sm">{node.tool}</TableCell>
                          <TableCell>{node.callCount}</TableCell>
                          <TableCell>{node.deniedCount}</TableCell>
                          <TableCell className="font-mono text-sm">
                            {node.agentIds.join(", ")}
                          </TableCell>
                        </TableRow>
                      ) : null
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>

            <Card id="edges">
              <CardHeader>
                <CardTitle className="text-base">Handoff edges</CardTitle>
                <CardDescription>
                  Agent-to-agent edges only. Each carries its evidence: how
                  many events, first and last seen, and the event type of the
                  first one.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {handoffEdges.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No handoff edges. No telemetry event shows one agent
                    invoking another — shared tool use does not create an edge.
                  </p>
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>From</TableHead>
                        <TableHead>To</TableHead>
                        <TableHead>Events</TableHead>
                        <TableHead>First seen</TableHead>
                        <TableHead>Last seen</TableHead>
                        <TableHead>Example event</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {handoffEdges.map((edge) => (
                        <TableRow key={edge.id}>
                          <TableCell className="font-mono text-sm">{nodeLabel(edge.from)}</TableCell>
                          <TableCell className="font-mono text-sm">{nodeLabel(edge.to)}</TableCell>
                          <TableCell>{edge.count}</TableCell>
                          <TableCell className="text-sm">{new Date(edge.firstSeen).toLocaleString()}</TableCell>
                          <TableCell className="text-sm">{new Date(edge.lastSeen).toLocaleString()}</TableCell>
                          <TableCell className="font-mono text-sm">{edge.exampleEventType}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </CardContent>
            </Card>

            <Card id="tool-edges">
              <CardHeader>
                <CardTitle className="text-base">Tool-use edges</CardTitle>
                <CardDescription>
                  One row per (agent, tool) pair, with the same evidence.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Agent</TableHead>
                      <TableHead>Tool</TableHead>
                      <TableHead>Calls</TableHead>
                      <TableHead>First seen</TableHead>
                      <TableHead>Last seen</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {toolEdges.map((edge) => (
                      <TableRow key={edge.id}>
                        <TableCell className="font-mono text-sm">{nodeLabel(edge.from)}</TableCell>
                        <TableCell className="font-mono text-sm">{nodeLabel(edge.to)}</TableCell>
                        <TableCell>{edge.count}</TableCell>
                        <TableCell className="text-sm">{new Date(edge.firstSeen).toLocaleString()}</TableCell>
                        <TableCell className="text-sm">{new Date(edge.lastSeen).toLocaleString()}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </>
        )}

        <Card id="edge-rules">
          <CardHeader>
            <CardTitle className="text-base">What counts as an edge</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm text-muted-foreground">
            <p>
              <strong className="text-foreground">Agent → tool.</strong> The
              agent posted a <code>tool.invocation</code> or{" "}
              <code>tool.decision</code> event naming that tool.
            </p>
            <p>
              <strong className="text-foreground">Agent → agent.</strong>{" "}
              Only where the telemetry shows an invocation: an event whose
              type is <code>agent.handoff</code>,{" "}
              <code>agent.delegation</code>, <code>agent.invoke</code>,{" "}
              <code>agent.call</code>, <code>agent.spawn</code> or a sibling
              type (full list in <code>src/lib/dependency-graph.ts</code>),
              or a tool call whose tool is an agent-invocation tool
              (<code>agent.invoke</code>, <code>delegate</code>,{" "}
              <code>handoff</code> and siblings) naming the target agent in
              the payload.
            </p>
            <p>
              <strong className="text-foreground">What does not count.</strong>{" "}
              Shared tool use, co-occurrence in a time window, a shared
              target, or a shared session id. None of those is an invocation,
              and the graph never draws an edge for them. A tool→tool edge
              is never drawn either: no telemetry event names a callee tool.
            </p>
            <p>
              <strong className="text-foreground">Blast radius.</strong>{" "}
              Everything reachable downstream of an agent by following
              directed edges — agents it invokes (transitively) and the
              tools those agents call. It answers &ldquo;what breaks if I
              quarantine this agent?&rdquo; Cycles end the walk: a visited
              node is never visited twice.
            </p>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
