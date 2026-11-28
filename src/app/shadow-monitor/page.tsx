"use client";

import { useCallback, useEffect, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  EXAMPLE_PRODUCTION_CONFIG,
  EXAMPLE_SHADOW_CONFIG,
  type ConfigDifference,
} from "@/lib/config-diff";
import type { ShadowDecision } from "@/lib/shadow-decisions";

const KIND_LABEL: Record<ConfigDifference["kind"], string> = {
  "added-permission": "Added permission",
  "removed-permission": "Removed permission",
  "added-parameter": "Added parameter",
  "removed-parameter": "Removed parameter",
  "changed-parameter": "Changed parameter",
  "changed-field": "Changed field",
};

function differenceText(difference: ConfigDifference): string {
  switch (difference.kind) {
    case "added-permission":
    case "removed-permission":
      return difference.permission;
    case "added-parameter":
    case "removed-parameter":
      return `${difference.parameter} = ${JSON.stringify(difference.value)}`;
    case "changed-parameter":
      return `${difference.parameter}: ${JSON.stringify(difference.from)} → ${JSON.stringify(difference.to)}`;
    case "changed-field":
      return `${difference.field}: ${JSON.stringify(difference.from)} → ${JSON.stringify(difference.to)}`;
  }
}

export default function ShadowMonitorPage() {
  const [productionJson, setProductionJson] = useState(EXAMPLE_PRODUCTION_CONFIG);
  const [shadowJson, setShadowJson] = useState(EXAMPLE_SHADOW_CONFIG);
  const [differences, setDifferences] = useState<ConfigDifference[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<ShadowDecision[]>([]);
  const [busy, setBusy] = useState(false);

  const loadDecisions = useCallback(async () => {
    try {
      const response = await fetch("/api/shadow-monitor");
      if (!response.ok) return;
      const data = (await response.json()) as { decisions: ShadowDecision[] };
      setDecisions(data.decisions);
    } catch {
      // History is a nicety; a failed load must not block the diff.
    }
  }, []);

  useEffect(() => {
    loadDecisions();
  }, [loadDecisions]);

  const runDiff = async () => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const response = await fetch("/api/shadow-monitor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "diff", productionJson, shadowJson }),
      });
      const data = (await response.json()) as {
        differences?: ConfigDifference[];
        error?: string;
      };
      if (!response.ok) throw new Error(data.error ?? `Diff failed with ${response.status}.`);
      setDifferences(data.differences ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Diff failed.");
      setDifferences(null);
    } finally {
      setBusy(false);
    }
  };

  const decide = async (action: "approve" | "reject") => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const response = await fetch("/api/shadow-monitor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, productionJson, shadowJson }),
      });
      const data = (await response.json()) as {
        decision?: ShadowDecision;
        differences?: ConfigDifference[];
        error?: string;
      };
      if (!response.ok) throw new Error(data.error ?? `Decision failed with ${response.status}.`);
      setDifferences(data.differences ?? []);
      setNotice(
        action === "approve"
          ? "Approved: the shadow config is accepted. Recorded as a governance event."
          : "Rejected: production stays the expected config. Recorded as a governance event."
      );
      await loadDecisions();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Decision failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Shadow Monitor"
        description="Compare a production agent config with a shadow config. Paste real configs, or use the prefilled example data below (Janus v1.2.3 vs v1.2.4-shadow)."
      />
      <div className="grid gap-6">
        <Card>
          <CardHeader>
            <CardTitle>Configuration diff</CardTitle>
            <CardDescription>
              The two textareas are prefilled with example data — Janus
              production v1.2.3 and shadow v1.2.4-shadow. Replace them with real
              configs to diff those instead.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="production-config">Production config (JSON)</Label>
                <Textarea
                  id="production-config"
                  value={productionJson}
                  onChange={(e) => setProductionJson(e.target.value)}
                  rows={14}
                  className="font-mono text-sm"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="shadow-config">Shadow config (JSON)</Label>
                <Textarea
                  id="shadow-config"
                  value={shadowJson}
                  onChange={(e) => setShadowJson(e.target.value)}
                  rows={14}
                  className="font-mono text-sm"
                />
              </div>
            </div>
            {error && <p className="text-sm text-red-500">{error}</p>}
            {notice && <p className="text-sm text-emerald-600">{notice}</p>}
            <div className="flex flex-wrap gap-2">
              <Button onClick={runDiff} disabled={busy}>
                {busy ? "Working…" : "Diff"}
              </Button>
              <Button variant="outline" onClick={() => decide("approve")} disabled={busy}>
                Approve
              </Button>
              <Button variant="outline" onClick={() => decide("reject")} disabled={busy}>
                Reject
              </Button>
            </div>
            <p className="text-sm text-muted-foreground">
              Approving accepts the shadow config. Rejecting keeps production as
              the expected config — nothing changes on the production side.
              Either way the decision is written to the governance events list.
            </p>
          </CardContent>
        </Card>

        {differences !== null && (
          <Card>
            <CardHeader>
              <CardTitle>Differences</CardTitle>
              <CardDescription>
                {differences.length === 0
                  ? "No differences: the configs match."
                  : `${differences.length} difference${differences.length === 1 ? "" : "s"} found.`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {differences.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Production and shadow configs are identical.
                </p>
              ) : (
                <ul className="list-disc list-inside space-y-2 text-muted-foreground">
                  {differences.map((difference, index) => (
                    <li key={index}>
                      <span className="font-semibold text-foreground">
                        {KIND_LABEL[difference.kind]}:
                      </span>{" "}
                      <code className="text-sm bg-muted rounded px-1 py-0.5">
                        {differenceText(difference)}
                      </code>{" "}
                      {difference.detail}
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Decision history</CardTitle>
            <CardDescription>Approve and Reject decisions, newest first.</CardDescription>
          </CardHeader>
          <CardContent>
            {decisions.length === 0 ? (
              <p className="text-sm text-muted-foreground">No decisions recorded yet.</p>
            ) : (
              <ul className="space-y-3">
                {decisions.map((decision) => (
                  <li key={decision.id} className="flex flex-wrap items-center gap-3 rounded-md border p-3">
                    <Badge variant={decision.decision === "approved" ? "default" : "secondary"}>
                      {decision.decision === "approved" ? "Approved" : "Rejected"}
                    </Badge>
                    <span className="text-sm">
                      {decision.agentName}: production {decision.productionVersion} vs shadow{" "}
                      {decision.shadowVersion} — {decision.differenceCount} difference
                      {decision.differenceCount === 1 ? "" : "s"}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {new Date(decision.decidedAt).toLocaleString()}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
