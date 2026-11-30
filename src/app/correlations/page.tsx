import Link from "next/link";
import { getCorrelations } from "@/lib/cross-agent-correlation";
import { PageHeader } from "@/components/page-header";
import { CorrelationClusterList } from "@/components/correlation-cluster-list";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type SearchParams = {
  agentId?: string;
};

export default async function CorrelationsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;
  const agentId =
    params.agentId?.trim() && params.agentId !== "all" ? params.agentId.trim() : undefined;

  const { clusters, counts } = await getCorrelations({ agentId });
  const all = await getCorrelations();
  const agents = Array.from(new Set(all.clusters.flatMap((c) => c.agentIds))).sort();

  const filterHref = (next: Partial<SearchParams>) => {
    const merged: Record<string, string> = {};
    const current: SearchParams = {
      ...(agentId ? { agentId } : {}),
    };
    for (const [key, value] of Object.entries({ ...current, ...next })) {
      if (value) merged[key] = value;
    }
    const query = new URLSearchParams(merged).toString();
    return query ? `/correlations?${query}` : "/correlations";
  };

  return (
    <>
      <PageHeader
        title="Cross-Agent Correlation"
        description="Two or more agents running the same ordered tool sequence inside a 5-minute window — the signal of a coordinated attack."
      />
      <div className="space-y-6">
        <div className="grid gap-4 md:grid-cols-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Total clusters</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.total}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Active clusters</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.active}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Agents involved</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">{counts.agentsInvolved}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Acknowledged · Dismissed</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-bold">
                {counts.acknowledged} · {counts.dismissed}
              </p>
            </CardContent>
          </Card>
        </div>
        <p className="text-sm text-muted-foreground">
          {counts.active} active · {counts.acknowledged} acknowledged · {counts.dismissed}{" "}
          dismissed. Clusters cover only the telemetry held in the current server process.
          Telemetry is stored in memory and lost on restart, and acknowledged or dismissed
          clusters return if the server restarts. Every cluster is high severity: any
          multi-agent identical-sequence cluster is the threat. No score or probability
          is computed.
        </p>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Filters</CardTitle>
          </CardHeader>
          <CardContent>
            <form method="get" action="/correlations" className="flex flex-wrap items-end gap-2">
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
              <Button type="submit">Apply filters</Button>
              <Button variant="outline" asChild>
                <Link href="/correlations">Clear</Link>
              </Button>
            </form>
            <p className="mt-2 text-sm text-muted-foreground">
              Filters are read from the URL, so a filtered view can be shared as a link.
            </p>
          </CardContent>
        </Card>

        <CorrelationClusterList clusters={clusters} />
      </div>
    </>
  );
}
