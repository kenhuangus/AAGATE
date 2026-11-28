import Link from "next/link";
import { getGovernanceEvents } from "@/lib/governance-store";
import { getDemoAgents, getLiveAgents } from "@/lib/telemetry-agent-store";
import { listKillSwitches } from "@/lib/killswitch";
import { parseOverviewMode } from "@/lib/agent-filters";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader } from "@/components/page-header";
import { AgentOverview } from "@/components/agent-overview";

const getSeverityBadge = (severity: "Low" | "Medium" | "High" | "Critical") => {
  switch (severity) {
    case "Low":
      return <Badge variant="outline" className="border-emerald-500 text-emerald-500">Low</Badge>;
    case "Medium":
      return <Badge variant="outline" className="border-yellow-500 text-yellow-500">Medium</Badge>;
    case "High":
      return <Badge variant="outline" className="border-orange-500 text-orange-500">High</Badge>;
    case "Critical":
      return <Badge variant="outline" className="border-red-500 text-red-500">Critical</Badge>;
  }
};

const aggregateRiskHistory = (
  agents: Awaited<ReturnType<typeof getLiveAgents>>
) => {
  const history: { [date: string]: { total: number; count: number } } = {};
  agents.forEach(agent => {
    agent.riskHistory.forEach(h => {
      if (!history[h.date]) {
        history[h.date] = { total: 0, count: 0 };
      }
      history[h.date].total += h.riskScore;
      history[h.date].count++;
    });
  });

  return Object.entries(history).map(([date, { total, count }]) => ({
    date,
    riskScore: Math.round(total / count),
  })).sort((a,b) => new Date(a.date).getTime() - new Date(b.date).getTime());
};

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ mode?: string }>;
}) {
  const { mode: modeParam } = await searchParams;
  const mode = parseOverviewMode(modeParam);
  const governanceEvents = await getGovernanceEvents();
  const killSwitches = await listKillSwitches();
  const quarantinedIds = new Set(killSwitches.map((entry) => entry.agentId));
  const agents = mode === "demo" ? await getDemoAgents() : await getLiveAgents();
  const overallRiskHistory = aggregateRiskHistory(agents);
  const overviewAgents = agents.map((agent) => ({
    ...agent,
    isDemo: mode === "demo",
    isQuarantined: quarantinedIds.has(agent.id),
  }));

  return (
    <>
      <PageHeader
        title="Agent Overview"
        description="A summary of all registered AI agents and their current status."
      >
        <div className="flex gap-2">
          <Button variant="outline" asChild>
            <Link href="/api/reports?format=csv">Export CSV</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href="/api/reports?format=summary">Export summary</Link>
          </Button>
        </div>
      </PageHeader>
      <div className="grid gap-6">
        <AgentOverview agents={overviewAgents} riskHistory={overallRiskHistory} mode={mode} />
        <Card>
          <CardHeader>
            <CardTitle>Recent Governance Events</CardTitle>
            <CardDescription>Latest signals emitted by the control plane (draft schemas).</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Event</TableHead>
                  <TableHead>Agent</TableHead>
                  <TableHead>Summary</TableHead>
                  <TableHead className="text-right">Severity</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {governanceEvents.map(event => (
                  <TableRow key={event.eventId}>
                    <TableCell>
                      <div className="font-medium">{event.eventType}</div>
                      <div className="text-xs text-muted-foreground">{new Date(event.timestamp).toLocaleString()}</div>
                    </TableCell>
                    <TableCell>{event.agentId ?? "—"}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{event.summary}</TableCell>
                    <TableCell className="text-right">{getSeverityBadge(event.severity)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
