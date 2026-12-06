import Link from "next/link";
import { listIncidents, type IncidentSeverity, type IncidentType } from "@/lib/incidents";
import { explainAivssResult } from "@/lib/aivss";
import { getTelemetryAgents } from "@/lib/telemetry-agent-store";
import { PageHeader } from "@/components/page-header";
import { SavedViews } from "@/components/saved-views";
import { ScoreExplainer } from "@/components/score-explainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const SEVERITY_BADGE: Record<string, string> = {
  Critical: "border-red-500 text-red-500",
  High: "border-orange-500 text-orange-500",
  Medium: "border-yellow-500 text-yellow-500",
  Low: "border-emerald-500 text-emerald-500",
};

const TYPES: IncidentType[] = ["anomaly", "policy-violation", "loop", "starvation", "flooding", "prompt-injection"];

export default async function IncidentsPage({
  searchParams,
}: {
  searchParams: Promise<{ agent?: string; type?: string; status?: string; severity?: string }>;
}) {
  const {
    agent: agentFilter,
    type: typeFilter,
    status: statusFilter,
    severity: severityFilter,
  } = await searchParams;
  const [incidents, agents] = await Promise.all([listIncidents(), getTelemetryAgents()]);
  const agentNames = new Map(agents.map((a) => [a.id, a.name]));

  const filtered = incidents.filter((incident) => {
    if (agentFilter && incident.agentId !== agentFilter) return false;
    if (typeFilter && incident.type !== typeFilter) return false;
    if (statusFilter && incident.status !== statusFilter) return false;
    if (severityFilter && incident.severity !== severityFilter) return false;
    return true;
  });

  // The current view as a query string, for SavedViews (save/apply/delete).
  const currentQuery = new URLSearchParams(
    Object.entries({
      ...(agentFilter ? { agent: agentFilter } : {}),
      ...(typeFilter ? { type: typeFilter } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(severityFilter ? { severity: severityFilter } : {}),
    })
  ).toString();

  const openCount = incidents.filter((i) => i.status !== "Resolved").length;

  return (
    <>
      <PageHeader
        title="Incidents"
        description={`${openCount} open incident${openCount === 1 ? "" : "s"} — highest severity first. Acknowledge, assign, contain, and resolve from the detail view.`}
      >
        <Button variant="outline" asChild>
          <Link href="/digest">Weekly digest</Link>
        </Button>
        <Button variant="outline" asChild>
          <Link href="/alerts">Alert settings</Link>
        </Button>
      </PageHeader>
      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Filter</CardTitle>
            <CardDescription>Filter by agent, type, or status. Sorted by severity, then AIVSS score.</CardDescription>
          </CardHeader>
          <CardContent>
            <form method="get" className="flex flex-wrap gap-3">
              <select name="agent" defaultValue={agentFilter ?? ""} className="rounded-md border bg-background px-3 py-2 text-sm">
                <option value="">All agents</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>{agent.name} ({agent.id})</option>
                ))}
              </select>
              <select name="type" defaultValue={typeFilter ?? ""} className="rounded-md border bg-background px-3 py-2 text-sm">
                <option value="">All types</option>
                {TYPES.map((type) => (
                  <option key={type} value={type}>{type}</option>
                ))}
              </select>
              <select name="status" defaultValue={statusFilter ?? ""} className="rounded-md border bg-background px-3 py-2 text-sm">
                <option value="">All statuses</option>
                {["New", "Acknowledged", "Contained", "Resolved"].map((status) => (
                  <option key={status} value={status}>{status}</option>
                ))}
              </select>
              <select name="severity" defaultValue={severityFilter ?? ""} className="rounded-md border bg-background px-3 py-2 text-sm">
                <option value="">All severities</option>
                {(["Critical", "High", "Medium", "Low"] as IncidentSeverity[]).map((severity) => (
                  <option key={severity} value={severity}>{severity}</option>
                ))}
              </select>
              <Button type="submit" variant="outline">Apply</Button>
              <Button type="submit" variant="ghost" formAction="/incidents">Clear</Button>
            </form>
            <div className="mt-4 border-t pt-4">
              <SavedViews path="/incidents" currentQuery={currentQuery} />
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Incident queue</CardTitle>
            <CardDescription>{filtered.length} incident{filtered.length === 1 ? "" : "s"} shown.</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Incident</TableHead>
                  <TableHead>Agent</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Severity</TableHead>
                  <TableHead>AIVSS</TableHead>
                  <TableHead>SSVC / BOD</TableHead>
                  <TableHead>First seen</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={9} className="text-center text-muted-foreground">
                      No incidents match. Incidents are seeded from QSAF alerts, UEBA scores, and denied policy decisions.
                    </TableCell>
                  </TableRow>
                ) : (
                  filtered.map((incident) => (
                    <TableRow key={incident.id}>
                      <TableCell>
                        <div className="font-medium">{incident.title}</div>
                        <div className="text-xs text-muted-foreground">{incident.summary.slice(0, 120)}</div>
                      </TableCell>
                      <TableCell>{agentNames.get(incident.agentId) ?? incident.agentId}</TableCell>
                      <TableCell>{incident.type}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className={SEVERITY_BADGE[incident.severity]}>{incident.severity}</Badge>
                      </TableCell>
                      <TableCell>
                        {incident.aivss ? (
                          <div className="max-w-md space-y-1">
                            <span>
                              {incident.aivss.aivss} ({incident.aivss.effectClass}
                              {incident.aivss.provisional ? ", provisional" : ""})
                            </span>
                            <ScoreExplainer explanation={explainAivssResult(incident.aivss)} />
                          </div>
                        ) : (
                          <span className="text-muted-foreground">not assessed</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {incident.ssvcDecision ? (
                          <span>
                            {incident.ssvcDecision.recommended} ({incident.ssvcDecision.recommendedLabel})
                            {incident.ssvcDecision.a2OverlayApplied ? " · A2 overlay" : ""}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell>{new Date(incident.firstSeen).toLocaleString()}</TableCell>
                      <TableCell><Badge variant="secondary">{incident.status}</Badge></TableCell>
                      <TableCell>
                        <Button variant="outline" size="sm" asChild>
                          <Link href={`/incidents/${incident.id}`}>Open</Link>
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
