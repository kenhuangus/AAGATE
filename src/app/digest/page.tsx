import Link from "next/link";
import { buildDigestForWeek, buildDigestText, parseWeekParam } from "@/lib/digest";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DigestActions } from "@/components/digest-actions";

/**
 * Weekly digest page (Phase 4.1). Printable summary of one Monday–Sunday
 * week. `?week=YYYY-MM-DD` picks the week (snapped to its Monday);
 * default is the current week.
 */
export default async function DigestPage({
  searchParams,
}: {
  searchParams: Promise<{ week?: string }>;
}) {
  const { week } = await searchParams;
  const validWeek = week && parseWeekParam(week) ? week : undefined;
  const digest = await buildDigestForWeek(validWeek);
  const text = buildDigestText(digest);
  const weekParam = digest.weekStart.slice(0, 10);

  const prevWeek = new Date(digest.weekStart);
  prevWeek.setUTCDate(prevWeek.getUTCDate() - 7);
  const nextWeek = new Date(digest.weekStart);
  nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);

  return (
    <>
      <PageHeader
        title="Weekly digest"
        description={`Week of ${digest.weekLabel} — agents added, incidents opened and resolved, highest-risk agent, policy changes, kill-switch activations.`}
      >
        <DigestActions text={text} week={weekParam} />
      </PageHeader>
      <div className="grid gap-6">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href={`/digest?week=${prevWeek.toISOString().slice(0, 10)}`}>← Previous week</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/digest">Current week</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href={`/digest?week=${nextWeek.toISOString().slice(0, 10)}`}>Next week →</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/alerts">Alert settings</Link>
          </Button>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Agents added ({digest.agentsAdded.length})</CardTitle>
            <CardDescription>{digest.agentsAddedNote}</CardDescription>
          </CardHeader>
          <CardContent>
            {digest.agentsAdded.length === 0 ? (
              <p className="text-sm text-muted-foreground">No agents registered this week.</p>
            ) : (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {digest.agentsAdded.map((agent) => (
                  <li key={agent.id}>
                    <Link href={`/agent/${agent.id}`} className="font-medium underline">
                      {agent.name}
                    </Link>{" "}
                    — registered {new Date(agent.registeredAt).toLocaleDateString()}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Incidents opened ({digest.incidentsOpened.total})</CardTitle>
            <CardDescription>
              Same counts as the Incidents page for this week. Resolved in week:{" "}
              {digest.incidentsResolvedInWeek.total} · Currently resolved:{" "}
              {digest.incidentsCurrentlyResolved} · Currently open: {digest.incidentsCurrentlyOpen}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {digest.incidentsOpened.total === 0 ? (
              <p className="text-sm text-muted-foreground">No incidents opened this week.</p>
            ) : (
              <>
                <p className="mb-2 text-sm">
                  By severity:{" "}
                  {Object.entries(digest.incidentsOpened.bySeverity)
                    .map(([severity, count]) => `${severity} ${count}`)
                    .join(" · ")}
                </p>
                <ul className="list-disc space-y-1 pl-5 text-sm">
                  {digest.incidentsOpened.items.map((item) => (
                    <li key={item.id}>
                      [{item.severity}]{" "}
                      <Link href={`/incidents/${item.id}`} className="font-medium underline">
                        {item.title}
                      </Link>{" "}
                      — first seen {new Date(item.firstSeen).toLocaleDateString()}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Highest-risk agent</CardTitle>
          </CardHeader>
          <CardContent>
            {digest.highestRiskAgent ? (
              <p className="text-sm">
                <Link href={`/agent/${digest.highestRiskAgent.id}`} className="font-medium underline">
                  {digest.highestRiskAgent.name}
                </Link>{" "}
                — risk score {digest.highestRiskAgent.riskScore}, {digest.highestRiskAgent.status}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">No agents yet.</p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Policy changes ({digest.policyChanges.total})</CardTitle>
            <CardDescription>
              Policy audit decisions and policy governance events recorded this week.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {digest.policyChanges.items.length === 0 ? (
              <p className="text-sm text-muted-foreground">No policy activity this week.</p>
            ) : (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {digest.policyChanges.items.map((change, i) => (
                  <li key={`${change.timestamp}-${i}`}>
                    {new Date(change.timestamp).toLocaleDateString()} — {change.summary}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Kill-switch activations ({digest.killSwitchActivations.length})</CardTitle>
          </CardHeader>
          <CardContent>
            {digest.killSwitchActivations.length === 0 ? (
              <p className="text-sm text-muted-foreground">No kill switches activated this week.</p>
            ) : (
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {digest.killSwitchActivations.map((activation) => (
                  <li key={`${activation.agentId}-${activation.activatedAt}`}>
                    <Link href={`/agent/${activation.agentId}`} className="font-medium underline">
                      {activation.agentId}
                    </Link>{" "}
                    — {activation.reason} ({new Date(activation.activatedAt).toLocaleDateString()})
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Plain text</CardTitle>
            <CardDescription>Copy it with “Copy as text” above, or send it from the same button row.</CardDescription>
          </CardHeader>
          <CardContent>
            <pre className="whitespace-pre-wrap text-sm">{text}</pre>
          </CardContent>
        </Card>

        <p className="text-sm text-muted-foreground">
          Back to the{" "}
          <Link href={digest.dashboardLink} className="underline">
            dashboard
          </Link>
          .
        </p>
      </div>
    </>
  );
}
