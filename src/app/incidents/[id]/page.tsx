import Link from "next/link";
import { notFound } from "next/navigation";
import { getIncident } from "@/lib/incidents";
import { explainAivssResult } from "@/lib/aivss";
import { getTelemetryAgentById } from "@/lib/telemetry-agent-store";
import { getKillSwitch } from "@/lib/killswitch";
import {
  acknowledgeIncidentAction,
  assignIncidentAction,
  containIncidentAction,
  quarantineIncidentAgentAction,
  resolveIncidentAction,
} from "@/actions/incidents";
import { PageHeader } from "@/components/page-header";
import { RecordVisit } from "@/components/recent-tracker";
import { ScoreExplainer } from "@/components/score-explainer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";

export default async function IncidentDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const incident = await getIncident(id);
  if (!incident) notFound();

  const agent = await getTelemetryAgentById(incident.agentId).catch(() => undefined);
  const quarantine = await getKillSwitch(incident.agentId);
  const agentName = agent?.name ?? incident.agentId;
  const calculatorParams = new URLSearchParams({
    agentId: incident.agentId,
  });
  if (incident.aivss) {
    calculatorParams.set("cvssBte", String(incident.aivss.cvssBte));
    for (const part of incident.aivss.vector.split("/")) {
      const [key, value] = part.split(":");
      if (key && value) calculatorParams.set(key.toLowerCase(), value);
    }
  }
  const calculatorHref = `/risk-calculator?${calculatorParams.toString()}`;

  const acknowledge = acknowledgeIncidentAction.bind(null, incident.id);
  const contain = containIncidentAction.bind(null, incident.id);
  const resolve = resolveIncidentAction.bind(null, incident.id);
  const assign = assignIncidentAction.bind(null, incident.id);
  const quarantineAgent = quarantineIncidentAgentAction.bind(
    null,
    incident.id,
    incident.agentId,
    agentName
  );

  return (
    <>
      <RecordVisit kind="incident" id={incident.id} name={incident.title} href={`/incidents/${incident.id}`} />
      <PageHeader
        title={incident.title}
        description={`${incident.type} · ${incident.severity} severity · first seen ${new Date(incident.firstSeen).toLocaleString()}`}
      />
      <div className="grid gap-6">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{incident.status}</Badge>
          {incident.assignee ? <Badge variant="outline">Assigned to {incident.assignee}</Badge> : null}
          {quarantine ? <Badge variant="destructive">Agent quarantined</Badge> : null}
          <Button variant="outline" asChild>
            <Link href={`/agent/${incident.agentId}`}>Open agent</Link>
          </Button>
          <Button variant="outline" asChild>
            <Link href={calculatorHref}>Open in calculator</Link>
          </Button>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Summary</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <p>{incident.summary}</p>
            <p className="text-sm text-muted-foreground">
              Agent: {agentName} ({incident.agentId})
            </p>
            {incident.suggestedRemediation ? (
              <p className="text-sm">
                <span className="font-medium">Suggested remediation: </span>
                {incident.suggestedRemediation}
              </p>
            ) : null}
          </CardContent>
        </Card>

        <div className="grid gap-6 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>AIVSS (v1.0)</CardTitle>
              <CardDescription>Scored only from a real five-metric vector + CVSS-BTE.</CardDescription>
            </CardHeader>
            <CardContent>
              {incident.aivss ? (
                <>
                  <dl className="space-y-1 text-sm">
                    <div className="flex justify-between"><dt>CVSS-BTE</dt><dd>{incident.aivss.cvssBte} ({incident.aivss.cvssBand})</dd></div>
                    <div className="flex justify-between"><dt>Effect Class</dt><dd>{incident.aivss.effectClass}{incident.aivss.provisional ? " (provisional)" : ""}</dd></div>
                    <div className="flex justify-between"><dt>Uplift U</dt><dd>{incident.aivss.upliftU ?? "unknown"}</dd></div>
                    <div className="flex justify-between"><dt>AIVSS</dt><dd>{incident.aivss.aivss}</dd></div>
                    <div className="flex justify-between"><dt>Range</dt><dd>{incident.aivss.aivssMin} – {incident.aivss.aivssMax} ({incident.aivss.classMin} – {incident.aivss.classMax})</dd></div>
                    <div className="flex justify-between"><dt>Vector</dt><dd className="font-mono">{incident.aivss.vector}</dd></div>
                  </dl>
                  <div className="mt-3 border-t pt-3">
                    <ScoreExplainer explanation={explainAivssResult(incident.aivss)} />
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Not assessed — no five-metric vector + CVSS-BTE was supplied for this finding.
                  Score it in the risk calculator and attach the result.
                </p>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>SSVC / BOD decision</CardTitle>
              <CardDescription>Remediation timeline, baseline beside recommendation.</CardDescription>
            </CardHeader>
            <CardContent>
              {incident.ssvcDecision ? (
                <dl className="space-y-1 text-sm">
                  <div className="flex justify-between"><dt>BOD baseline</dt><dd>{incident.ssvcDecision.baseline} ({incident.ssvcDecision.baselineLabel})</dd></div>
                  <div className="flex justify-between"><dt>Recommended</dt><dd>{incident.ssvcDecision.recommended} ({incident.ssvcDecision.recommendedLabel})</dd></div>
                  <div className="flex justify-between"><dt>A2 overlay applied</dt><dd>{incident.ssvcDecision.a2OverlayApplied ? "Yes" : "No"}</dd></div>
                </dl>
              ) : (
                <p className="text-sm text-muted-foreground">No BOD timeline computed for this incident yet.</p>
              )}
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Evidence</CardTitle>
            <CardDescription>Logs, signals, and policy ids behind this incident.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div>
              <h3 className="text-sm font-medium">Logs</h3>
              {incident.evidence.logs.length === 0 ? (
                <p className="text-sm text-muted-foreground">No logs attached.</p>
              ) : (
                <ul className="list-disc pl-5 text-sm">
                  {incident.evidence.logs.map((log, i) => <li key={i} className="font-mono">{log}</li>)}
                </ul>
              )}
            </div>
            <div>
              <h3 className="text-sm font-medium">Signals</h3>
              <p className="text-sm">{incident.evidence.signals.join(", ") || "—"}</p>
            </div>
            <div>
              <h3 className="text-sm font-medium">Policy ids</h3>
              <p className="text-sm">{incident.evidence.policyIds.join(", ") || "—"}</p>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Actions</CardTitle>
            <CardDescription>Status flow: New → Acknowledged → Contained → Resolved.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <form action={acknowledge}>
                <Button type="submit" disabled={incident.status !== "New"}>Acknowledge</Button>
              </form>
              <form action={contain}>
                <Button type="submit" variant="outline" disabled={incident.status !== "Acknowledged"}>Mark contained</Button>
              </form>
            </div>
            <form action={assign} className="flex flex-wrap items-end gap-2">
              <div className="space-y-2">
                <Label htmlFor="assignee">Assign to</Label>
                <Input id="assignee" name="assignee" placeholder="Full name" defaultValue={incident.assignee ?? ""} />
              </div>
              <Button type="submit" variant="outline">Assign</Button>
            </form>
            <form action={quarantineAgent} className="flex flex-wrap items-end gap-2">
              <div className="space-y-2">
                <Label htmlFor="quarantine-reason">Quarantine reason</Label>
                <Input id="quarantine-reason" name="reason" placeholder="Why quarantine this agent?" />
              </div>
              <Button type="submit" variant="destructive" disabled={Boolean(quarantine)}>Quarantine agent</Button>
            </form>
            <form action={resolve} className="space-y-2">
              <Label htmlFor="resolve-note">Resolve with a note</Label>
              <Textarea id="resolve-note" name="note" placeholder="What was done to resolve this incident?" />
              <Button type="submit" disabled={incident.status === "Resolved"}>Resolve</Button>
            </form>
            {incident.notes.length > 0 ? (
              <div>
                <h3 className="text-sm font-medium">Notes</h3>
                <ul className="space-y-2 text-sm">
                  {incident.notes.map((note, i) => (
                    <li key={i} className="rounded-md border p-2">
                      <span className="text-muted-foreground">{new Date(note.timestamp).toLocaleString()}{note.author ? ` · ${note.author}` : ""}: </span>
                      {note.text}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
