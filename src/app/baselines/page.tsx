import Link from "next/link";
import { getBaselines, DRIFT_KINDS, type DriftKind, type DriftSeverity } from "@/lib/baselines";
import { PageHeader } from "@/components/page-header";
import { BaselineDriftList } from "@/components/baseline-drift-list";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

type SearchParams = {
  severity?: string;
  agentId?: string;
  kind?: string;
};

const SEVERITIES = ["high", "medium", "low"] as const;

export default async function BaselinesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;
  const severity = SEVERITIES.includes(params.severity as (typeof SEVERITIES)[number])
    ? (params.severity as DriftSeverity)
    : undefined;
  const agentId =
    params.agentId?.trim() && params.agentId !== "all" ? params.agentId.trim() : undefined;
  const kind = DRIFT_KINDS.includes(params.kind as DriftKind)
    ? (params.kind as DriftKind)
    : undefined;

  const { baselines, flags, counts } = await getBaselines({ severity, agentId, kind });
  const all = await getBaselines();
  const agents = Array.from(new Set(all.baselines.map((b) => b.agentId))).sort();

  const filterHref = (next: Partial<SearchParams>) => {
    const merged: Record<string, string> = {};
    const current: SearchParams = {
      ...(severity ? { severity } : {}),
      ...(agentId ? { agentId } : {}),
      ...(kind ? { kind } : {}),
    };
    for (const [key, value] of Object.entries({ ...current, ...next })) {
      if (value) merged[key] = value;
    }
    const query = new URLSearchParams(merged).toString();
    return query ? `/baselines?${query}` : "/baselines";
  };

  return (
    <>
      <PageHeader
        title="Baseline Profiler"
        description="Per-agent baselines learned from the telemetry stream, and drift from those baselines."
      />
      <div className="space-y-6">
        <div className="grid gap-4 md:grid-cols-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Total drift flags</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.total}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">High severity</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.bySeverity.high}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Medium severity</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.bySeverity.medium}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Low severity</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.bySeverity.low}</p>
            </CardContent>
          </Card>
        </div>
        <p className="text-sm text-muted-foreground">
          {counts.active} active · {counts.acknowledged} acknowledged. Baselines cover only
          the telemetry held in the current server process. Telemetry is stored in memory
          and lost on restart, and a restart resets learning: every agent starts again
          from its first 20 tool-call events.
        </p>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Per-agent baselines</CardTitle>
          </CardHeader>
          <CardContent>
            {baselines.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No tool-call events in the telemetry stream yet. Baselines form once an
                agent has tool-call events; an agent with fewer than 20 is still learning
                and produces no drift flags.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Agent</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead>Events</TableHead>
                    <TableHead>Tools</TableHead>
                    <TableHead>Usual UTC hours</TableHead>
                    <TableHead>Baseline window</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {baselines.map((baseline) => (
                    <TableRow key={baseline.agentId}>
                      <TableCell className="font-mono text-sm">{baseline.agentId}</TableCell>
                      <TableCell>
                        {baseline.state === "learning" ? (
                          <Badge variant="secondary">
                            learning — {baseline.eventCount} events so far
                          </Badge>
                        ) : (
                          <Badge variant="default">active</Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        {baseline.eventCount} total · {baseline.baselineEventCount} baseline ·{" "}
                        {baseline.postBaselineEventCount} after
                      </TableCell>
                      <TableCell className="font-mono text-sm">
                        {baseline.tools.length === 0
                          ? "—"
                          : baseline.tools.map((t) => `${t.tool} (${t.count})`).join(", ")}
                      </TableCell>
                      <TableCell className="font-mono text-sm">
                        {baseline.usualHours.length === 0 ? "—" : baseline.usualHours.join(", ")}
                      </TableCell>
                      <TableCell className="text-sm">
                        {baseline.baselineWindowStart
                          ? `${new Date(baseline.baselineWindowStart).toLocaleString()} – ${new Date(baseline.baselineWindowEnd as string).toLocaleString()}`
                          : "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Filters</CardTitle>
          </CardHeader>
          <CardContent>
            {/* Native selects: the filter form is a plain GET form, and
                native selects are what a plain form submission carries. */}
            <form method="get" action="/baselines" className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-sm">
                Severity
                <select
                  name="severity"
                  defaultValue={severity ?? "all"}
                  className="h-10 w-40 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="all">All severities</option>
                  {SEVERITIES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Agent
                <select
                  name="agentId"
                  defaultValue={agentId ?? "all"}
                  className="h-10 w-56 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="all">All agents</option>
                  {agents.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm">
                Drift kind
                <select
                  name="kind"
                  defaultValue={kind ?? "all"}
                  className="h-10 w-64 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="all">All kinds</option>
                  {DRIFT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="submit">Apply filters</Button>
              <Button variant="outline" asChild>
                <Link href="/baselines">Clear</Link>
              </Button>
            </form>
            <div className="mt-3 flex flex-wrap gap-2">
              {SEVERITIES.map((s) => (
                <Link key={s} href={filterHref({ severity: s })}>
                  <Badge variant={severity === s ? "default" : "outline"}>{s}</Badge>
                </Link>
              ))}
              <span className="text-sm text-muted-foreground">
                Filter links above set the severity in the URL, so a filtered view can be shared.
              </span>
            </div>
            <p className="mt-2 text-sm text-muted-foreground">
              Filters are read from the URL, so a filtered view can be shared as a link.
            </p>
          </CardContent>
        </Card>

        <BaselineDriftList flags={flags} />
      </div>
    </>
  );
}
