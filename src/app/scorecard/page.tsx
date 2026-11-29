import Link from "next/link";
import { buildScorecardForNow } from "@/lib/scorecard";
import { explainAivssResult } from "@/lib/aivss";
import { PageHeader } from "@/components/page-header";
import { ScoreExplainer } from "@/components/score-explainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
 * Scorecard page (Phase 4.2). One page for the auditor/manager: AIVSS
 * distribution, MAESTRO coverage, policy decisions, containment, agents.
 *
 * force-dynamic: the scorecard reads in-memory runtime state (incidents,
 * policy audit, kill switches). Without this, Next.js prerenders the page
 * once at build time and serves the build-time snapshot (zero incidents)
 * forever, even while /api/scorecard returns live data.
 */
export const dynamic = "force-dynamic";
export default async function ScorecardPage() {
  const scorecard = await buildScorecardForNow();
  const dist = scorecard.aivssDistribution;

  return (
    <>
      <PageHeader
        title="Scorecard"
        description={`Generated ${new Date(scorecard.generatedAt).toLocaleString()} · policy decisions and containment cover the last ${scorecard.windowDays} days.`}
      >
        <Button variant="outline" asChild>
          <Link href="/api/scorecard?format=csv">Export CSV</Link>
        </Button>
      </PageHeader>
      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>AIVSS distribution — {dist.assessedTotal} assessed incidents</CardTitle>
            <CardDescription>{scorecard.aivssBasis}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-6 md:grid-cols-2">
              <div>
                <h3 className="mb-2 text-sm font-medium">By Effect Class</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Effect Class</TableHead>
                      <TableHead className="text-right">Incidents</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(["A2", "A1", "A0", "AX"] as const).map((effectClass) => (
                      <TableRow key={effectClass}>
                        <TableCell>{effectClass}</TableCell>
                        <TableCell className="text-right">{dist.byEffectClass[effectClass]}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <div>
                <h3 className="mb-2 text-sm font-medium">By AIVSS band</h3>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Band</TableHead>
                      <TableHead className="text-right">Incidents</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(["Critical", "High", "Medium", "Low", "None"] as const).map((band) => (
                      <TableRow key={band}>
                        <TableCell>{band}</TableCell>
                        <TableCell className="text-right">{dist.byBand[band]}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
            <p className="mt-4 text-sm text-muted-foreground">
              Not assessed: <strong>{dist.notAssessed}</strong> incident
              {dist.notAssessed === 1 ? "" : "s"} have no AIVSS vector and are counted
              separately — no score was invented for them.
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Assessed incidents — why this score</CardTitle>
            <CardDescription>
              One row per assessed incident: the Effect Class, the AIVSS score, and
              the plain-language reason for the class.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {scorecard.assessedIncidents.length === 0 ? (
              <p className="text-sm text-muted-foreground">No assessed incidents yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Incident</TableHead>
                    <TableHead>Effect Class</TableHead>
                    <TableHead className="text-right">AIVSS</TableHead>
                    <TableHead>Why this score</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {scorecard.assessedIncidents.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell>
                        <Link href={`/incidents/${row.id}`} className="font-medium underline">
                          {row.title}
                        </Link>
                      </TableCell>
                      <TableCell>{row.effectClass}</TableCell>
                      <TableCell className="text-right">{row.aivss}</TableCell>
                      <TableCell>
                        <ScoreExplainer explanation={explainAivssResult(row)} />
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
            <CardTitle>MAESTRO coverage</CardTitle>
            <CardDescription>
              Layers with at least one enabled mapped policy. Coverage is over enabled
              policies mapped by the table in src/lib/maestro.ts — the same table the
              MAESTRO threat-model page uses, so the two agree.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>MAESTRO layer</TableHead>
                  <TableHead>Covered</TableHead>
                  <TableHead>Enabled policies mapped here</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {scorecard.maestroCoverage.map((coverage, index) => (
                  <TableRow key={coverage.layer}>
                    <TableCell className="font-medium">Layer {index + 1}: {coverage.layer}</TableCell>
                    <TableCell>
                      {coverage.covered ? (
                        <Badge variant="outline" className="border-emerald-500 text-emerald-500">Covered</Badge>
                      ) : (
                        <Badge variant="outline" className="border-red-500 text-red-500">Not covered</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {coverage.policies.length > 0 ? coverage.policies.join(", ") : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {scorecard.unmappedPolicies.length > 0 && (
              <p className="mt-4 text-sm text-muted-foreground">
                Unmapped enabled policies (match no MAESTRO layer):{" "}
                {scorecard.unmappedPolicies.join(", ")}
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Policy decisions — last {scorecard.windowDays} days</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm">
              Total <strong>{scorecard.policyDecisionsLast30Days.total}</strong> · Allow{" "}
              <strong>{scorecard.policyDecisionsLast30Days.allow}</strong> · Deny{" "}
              <strong>{scorecard.policyDecisionsLast30Days.deny}</strong>
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Containment actions</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm">
              Kill switches currently active:{" "}
              <strong>{scorecard.containment.killSwitchesActive}</strong>
            </p>
            <p className="text-sm">
              Containment executions in the last {scorecard.windowDays} days:{" "}
              <strong>{scorecard.containment.containmentExecutedLast30Days}</strong>
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Agents — {scorecard.totalAgents} total</CardTitle>
            <CardDescription>
              By status:{" "}
              {Object.entries(scorecard.agentsByStatus)
                .map(([status, count]) => `${status} ${count}`)
                .join(" · ") || "none"}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <h3 className="mb-2 text-sm font-medium">Top 5 riskiest agents</h3>
            {scorecard.topRiskiestAgents.length === 0 ? (
              <p className="text-sm text-muted-foreground">No agents yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Agent</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Risk score</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {scorecard.topRiskiestAgents.map((agent) => (
                    <TableRow key={agent.id}>
                      <TableCell>
                        <Link href={`/agent/${agent.id}`} className="font-medium underline">
                          {agent.name}
                        </Link>
                      </TableCell>
                      <TableCell>{agent.status}</TableCell>
                      <TableCell className="text-right">{agent.riskScore}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            <p className="mt-4 text-sm text-muted-foreground">
              {scorecard.totalIncidents} incident{scorecard.totalIncidents === 1 ? "" : "s"} in
              the queue. See the{" "}
              <Link href="/incidents" className="underline">
                Incidents page
              </Link>{" "}
              and the{" "}
              <Link href="/digest" className="underline">
                weekly digest
              </Link>
              .
            </p>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
