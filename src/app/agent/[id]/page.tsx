import Link from "next/link";
import { notFound } from "next/navigation";
import { getPolicies } from "@/lib/data-store";
import { getTelemetryAgentById } from "@/lib/telemetry-agent-store";
import { getKillSwitch } from "@/lib/killswitch";
import { listTelemetry } from "@/lib/telemetry-stream";
import { buildToolTimeline } from "@/lib/tool-timeline";
import { getMaestroThreatModelForNow } from "@/lib/maestro-server";
import { QuarantineControls } from "@/components/quarantine-controls";
import { RecordVisit } from "@/components/recent-tracker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader } from "@/components/page-header";
import { RiskScoreChart } from "@/components/risk-score-chart";
import { Bot } from "lucide-react";

export default async function AgentDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const agent = await getTelemetryAgentById(id);

  if (!agent) {
    notFound();
  }

  const policies = await getPolicies();
  const agentPolicies = policies.filter((policy) => agent.policies.includes(policy.id));
  const quarantine = await getKillSwitch(id);
  const timeline = buildToolTimeline(await listTelemetry(), id);
  const maestro = await getMaestroThreatModelForNow(id);
  const maestroObserved = maestro.layers.filter((layer) => layer.observed);

  return (
    <>
      <RecordVisit kind="agent" id={agent.id} name={agent.name} href={`/agent/${agent.id}`} />
      <PageHeader
        title={
          <div className="flex items-center gap-2">
            <Bot className="w-8 h-8" />
            {agent.name}
          </div>
        }
        description={`Details for ${agent.type} agent, version ${agent.version}.`}
      >
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link href={`/risk-calculator?agentId=${encodeURIComponent(agent.id)}`}>Open in calculator</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href={`/baselines?agentId=${encodeURIComponent(agent.id)}`}>View baseline</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href={`/api/reports?format=csv&agentId=${encodeURIComponent(agent.id)}`}>Export CSV</Link>
          </Button>
        </div>
      </PageHeader>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>Quarantine</CardTitle>
          <CardDescription>
            Quarantine blocks the agent at the tool gateway. The action is recorded
            in Recent Governance Events.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <QuarantineControls
            agentId={agent.id}
            agentName={agent.name}
            quarantine={quarantine ?? null}
          />
        </CardContent>
      </Card>

      <Card className="mb-6">
        <CardHeader>
          <CardTitle>MAESTRO threat model</CardTitle>
          <CardDescription>
            The MAESTRO layers where this agent has shown threats, with the
            underlying flags and incidents as evidence. Only this
            agent&apos;s evidence lights up; policy coverage is system-wide.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {maestroObserved.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No MAESTRO threats observed for this agent yet — no
              prompt-injection flag, drift flag, or incident maps to a layer
              for this agent. See the{" "}
              <Link href="/maestro" className="underline">
                MAESTRO threat-model page
              </Link>{" "}
              for the whole system.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Layer</TableHead>
                  <TableHead>Observed threat</TableHead>
                  <TableHead>Mapping</TableHead>
                  <TableHead>Evidence</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {maestroObserved.map((layer) => (
                  <TableRow key={layer.number}>
                    <TableCell className="font-medium">
                      Layer {layer.number}: {layer.name}
                    </TableCell>
                    <TableCell>
                      {layer.observedThreats.length > 0 ? (
                        layer.observedThreats.map((o) => o.threat.name).join(", ")
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          Indirect signal only —{" "}
                          {layer.indirectSignals
                            .map((s) =>
                              s.source === "aivss"
                                ? `AIVSS ${s.effectClass} (${s.metricLabel})`
                                : "policy violation"
                            )
                            .join(", ")}
                        </span>
                      )}
                    </TableCell>
                    <TableCell>
                      {layer.observedThreats.some((o) => o.uncertain) ? (
                        <Badge variant="outline" className="border-amber-500 text-amber-500">
                          Uncertain mapping
                        </Badge>
                      ) : layer.observedThreats.some((o) => o.confidence === "inferred") ? (
                        <Badge variant="outline">Inferred mapping</Badge>
                      ) : layer.observedThreats.length > 0 ? (
                        <Badge variant="outline">Direct</Badge>
                      ) : (
                        <Badge variant="outline">Indirect signal</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <ul className="space-y-1">
                        {layer.observedThreats.flatMap((o) => o.evidence).map((item) => (
                          <li key={`${item.kind}:${item.id}`}>
                            <Link href={item.href} className="underline">
                              {item.label}
                            </Link>
                          </li>
                        ))}
                        {layer.indirectSignals.map((signal, index) => (
                          <li key={`${signal.evidence.id}:${index}`}>
                            <Link href={signal.evidence.href} className="underline">
                              {signal.evidence.label}
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Tabs defaultValue="metrics" className="w-full">
        <TabsList className="grid w-full grid-cols-4">
          <TabsTrigger value="metrics">Metrics</TabsTrigger>
          <TabsTrigger value="logs">Logs</TabsTrigger>
          <TabsTrigger value="policies">Policies</TabsTrigger>
          <TabsTrigger value="timeline">Timeline</TabsTrigger>
        </TabsList>
        <TabsContent value="metrics">
          <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3 mt-6">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Status</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{agent.status}</div>
                <p className="text-xs text-muted-foreground">
                  Last check-in: {new Date(agent.lastCheckIn).toLocaleString()}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Risk Score</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{agent.riskScore}</div>
                <p className="text-xs text-muted-foreground">
                  Based on recent activity and policy adherence
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-medium">Model</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{agent.model}</div>
                <p className="text-xs text-muted-foreground">
                  Version: {agent.version}
                </p>
              </CardContent>
            </Card>
          </div>
          <div className="mt-6">
            <RiskScoreChart data={agent.riskHistory} title={`Risk Score Trend for ${agent.name}`} />
          </div>
        </TabsContent>
        <TabsContent value="logs">
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>Agent Logs</CardTitle>
              <CardDescription>Real-time logs from the agent's operations.</CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Timestamp</TableHead>
                    <TableHead>Level</TableHead>
                    <TableHead>Message</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {agent.logs.map((log, index) => (
                    <TableRow key={index}>
                      <TableCell>{new Date(log.timestamp).toLocaleString()}</TableCell>
                      <TableCell><Badge variant={log.level === 'ERROR' ? 'destructive' : log.level === 'WARN' ? 'secondary' : 'outline'}>{log.level}</Badge></TableCell>
                      <TableCell className="font-mono">{log.message}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="policies">
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>Applied Policies</CardTitle>
              <CardDescription>Policies currently enforced on this agent.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {agentPolicies.map(policy => (
                  <div key={policy.id} className="p-4 border rounded-lg">
                    <h3 className="font-semibold">{policy.name}</h3>
                    <p className="text-sm text-muted-foreground">{policy.description}</p>
                    <Badge variant="secondary" className="mt-2">{policy.control}</Badge>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="timeline">
          <Card className="mt-6">
            <CardHeader>
              <CardTitle>Tool timeline</CardTitle>
              <CardDescription>
                Tool calls in order, from real telemetry. Allow/deny and policy
                ids come from the tool gateway; the AIVSS score shows only when
                the event carries one, otherwise “—”.
              </CardDescription>
            </CardHeader>
            <CardContent>
              {timeline.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No tool calls recorded yet. Use the SDK reportToolCall, or
                  send a request through the tool gateway.
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Time</TableHead>
                      <TableHead>Tool</TableHead>
                      <TableHead>Target</TableHead>
                      <TableHead>Decision</TableHead>
                      <TableHead>Policies</TableHead>
                      <TableHead>AIVSS</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {timeline.map((call, index) => (
                      <TableRow key={`${call.timestamp}-${index}`}>
                        <TableCell className="whitespace-nowrap">
                          {new Date(call.timestamp).toLocaleString()}
                        </TableCell>
                        <TableCell className="font-mono text-sm">{call.tool}</TableCell>
                        <TableCell className="font-mono text-sm break-all">{call.target}</TableCell>
                        <TableCell>
                          <Badge
                            variant={
                              call.decision === "allow"
                                ? "default"
                                : call.decision === "deny"
                                  ? "destructive"
                                  : "secondary"
                            }
                          >
                            {call.decision}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-sm">
                          {call.policyIds.length > 0 ? call.policyIds.join(", ") : "—"}
                        </TableCell>
                        <TableCell>{call.aivssScore === null ? "—" : call.aivssScore}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </>
  );
}
