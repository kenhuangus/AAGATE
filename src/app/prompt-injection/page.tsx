import Link from "next/link";
import { getPromptInjectionFlags, PROMPT_INJECTION_RULES } from "@/lib/prompt-injection";
import { PageHeader } from "@/components/page-header";
import { PromptInjectionList } from "@/components/prompt-injection-list";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type SearchParams = {
  severity?: string;
  agentId?: string;
  rule?: string;
};

const SEVERITIES = ["high", "medium", "low"] as const;

export default async function PromptInjectionPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const params = await searchParams;
  // The filter form submits "all" for an unfiltered field; treat it as unset.
  const severity = SEVERITIES.includes(params.severity as (typeof SEVERITIES)[number])
    ? (params.severity as (typeof SEVERITIES)[number])
    : undefined;
  const agentId =
    params.agentId?.trim() && params.agentId !== "all" ? params.agentId.trim() : undefined;
  const rule = PROMPT_INJECTION_RULES.some((r) => r.id === params.rule)
    ? (params.rule as (typeof PROMPT_INJECTION_RULES)[number]["id"])
    : undefined;

  const { flags, counts } = await getPromptInjectionFlags({ severity, agentId, rule });
  // Agent filter options come from the unfiltered scan so the dropdown
  // still lists every agent that has a flag.
  const all = await getPromptInjectionFlags();
  const agents = Array.from(new Set(all.flags.map((flag) => flag.agentId))).sort();

  const filterHref = (next: Partial<SearchParams>) => {
    const merged: Record<string, string> = {};
    const current: SearchParams = {
      ...(severity ? { severity } : {}),
      ...(agentId ? { agentId } : {}),
      ...(rule ? { rule } : {}),
    };
    for (const [key, value] of Object.entries({ ...current, ...next })) {
      if (value) merged[key] = value;
    }
    const query = new URLSearchParams(merged).toString();
    return query ? `/prompt-injection?${query}` : "/prompt-injection";
  };

  return (
    <>
      <PageHeader
        title="Prompt Injection"
        description="Tool calls and tool results in the telemetry stream, scanned for injected instructions."
      />
      <div className="space-y-6">
        <div className="grid gap-4 md:grid-cols-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-medium">Total flags</CardTitle>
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
          {counts.active} active · {counts.dismissed} dismissed. Flags cover only the telemetry
          held in the current server process. Telemetry is stored in memory and lost on restart,
          and dismissed flags return if the server restarts.
        </p>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Filters</CardTitle>
          </CardHeader>
          <CardContent>
            {/* Native selects: the filter form is a plain GET form, and
                native selects are what a plain form submission carries. */}
            <form method="get" action="/prompt-injection" className="flex flex-wrap items-end gap-2">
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
                Rule
                <select
                  name="rule"
                  defaultValue={rule ?? "all"}
                  className="h-10 w-64 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="all">All rules</option>
                  {PROMPT_INJECTION_RULES.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="submit">Apply filters</Button>
              <Button variant="outline" asChild>
                <Link href="/prompt-injection">Clear</Link>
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

        <PromptInjectionList flags={flags} />
      </div>
    </>
  );
}
