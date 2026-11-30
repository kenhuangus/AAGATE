"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { CrossAgentCluster } from "@/lib/cross-agent-correlation";

type Action = "acknowledge" | "create-incident" | "dismiss";

function ClusterRow({ cluster }: { cluster: CrossAgentCluster }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function runAction(action: Action) {
    setBusy(action);
    setError(null);
    setDone(null);
    try {
      const response = await fetch("/api/correlations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, flagId: cluster.id, reason: reason.trim() || undefined }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        incidentId?: string;
      };
      if (!response.ok) {
        setError(payload.error ?? `Request failed (${response.status}).`);
        return;
      }
      if (action === "create-incident") {
        setDone(payload.incidentId ? `Incident ${payload.incidentId} created.` : "Incident created.");
      } else if (action === "dismiss") {
        setDone("Cluster dismissed.");
      } else {
        setDone("Cluster acknowledged.");
      }
      window.location.reload();
    } catch {
      setError("Request failed. Check the connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Badge variant="outline" className="border-red-500 text-red-500">
            {cluster.severity}
          </Badge>
          <span>
            {cluster.agentCount} agents · same tool sequence
          </span>
          {cluster.acknowledged ? <Badge variant="secondary">Acknowledged</Badge> : null}
          {cluster.dismissed ? <Badge variant="secondary">Dismissed</Badge> : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          Agents{" "}
          {cluster.agentIds.map((agentId) => (
            <code key={agentId}>{agentId}</code>
          )).reduce<React.ReactNode[]>(
            (acc, node, i) => (i === 0 ? [node] : [...acc, ", ", node]),
            []
          )}{" "}
          · {new Date(cluster.firstSeen).toLocaleString()} –{" "}
          {new Date(cluster.lastSeen).toLocaleString()}
        </p>
        <p className="text-sm">
          Sequence:{" "}
          <code>{cluster.sequence.join(" → ")}</code>
        </p>
        <p className="rounded-md bg-muted p-3 font-mono text-sm break-words">
          Fingerprint: {cluster.fingerprint}
        </p>
        <p className="text-sm text-muted-foreground">Cluster id: {cluster.id}</p>
        {cluster.acknowledged && cluster.acknowledgeReason ? (
          <p className="text-sm text-muted-foreground">Acknowledge reason: {cluster.acknowledgeReason}</p>
        ) : null}
        {cluster.dismissed && cluster.dismissReason ? (
          <p className="text-sm text-muted-foreground">Dismiss reason: {cluster.dismissReason}</p>
        ) : null}
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {done ? <p className="text-sm text-muted-foreground">{done}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="Reason (optional, recorded with acknowledge and dismiss)"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className="max-w-sm"
          />
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null || cluster.acknowledged}
            onClick={() => runAction("acknowledge")}
          >
            {busy === "acknowledge" ? "Working…" : "Acknowledge"}
          </Button>
          <Button size="sm" disabled={busy !== null} onClick={() => runAction("create-incident")}>
            {busy === "create-incident" ? "Working…" : "Create incident"}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null || cluster.dismissed}
            onClick={() => runAction("dismiss")}
          >
            {busy === "dismiss" ? "Working…" : "Dismiss"}
          </Button>
        </div>
        {(cluster.acknowledged || cluster.dismissed) ? (
          <p className="text-sm text-muted-foreground">
            {cluster.acknowledged && cluster.acknowledgedAt
              ? `Acknowledged ${new Date(cluster.acknowledgedAt).toLocaleString()}. `
              : ""}
            {cluster.dismissed && cluster.dismissedAt
              ? `Dismissed ${new Date(cluster.dismissedAt).toLocaleString()}. `
              : ""}
            <a href="/incidents" className="underline">
              View incidents
            </a>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function CorrelationClusterList({ clusters }: { clusters: CrossAgentCluster[] }) {
  if (clusters.length === 0) {
    return (
      <Card>
        <CardContent className="p-8 text-center">
          <p className="font-semibold">No correlated clusters</p>
          <p className="text-sm text-muted-foreground">
            No two agents ran the same ordered tool sequence (2 or more tools)
            inside a 5-minute window in the telemetry held by the current
            server process. A cluster appears here once a second agent runs
            the same sequence.
          </p>
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      {clusters.map((cluster) => (
        <ClusterRow key={cluster.id} cluster={cluster} />
      ))}
    </div>
  );
}
