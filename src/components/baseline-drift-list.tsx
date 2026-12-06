"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { BaselineDriftFlag } from "@/lib/baselines";

const SEVERITY_BADGE: Record<string, string> = {
  high: "border-red-500 text-red-500",
  medium: "border-orange-500 text-orange-500",
  low: "border-emerald-500 text-emerald-500",
};

type Action = "acknowledge" | "create-incident" | "accept-as-new-normal";

function FlagRow({ flag }: { flag: BaselineDriftFlag }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function runAction(action: Action) {
    setBusy(action);
    setError(null);
    setDone(null);
    try {
      const response = await fetch("/api/baselines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, flagId: flag.id, reason: reason.trim() || undefined }),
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
      } else if (action === "accept-as-new-normal") {
        setDone("Accepted as new normal. The same drift will no longer flag.");
      } else {
        setDone("Flag acknowledged.");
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
          <Badge variant="outline" className={SEVERITY_BADGE[flag.severity]}>
            {flag.severity}
          </Badge>
          <span>{flag.kindLabel}</span>
          {flag.acknowledged ? <Badge variant="secondary">Acknowledged</Badge> : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          Agent <code>{flag.agentId}</code> · tool <code>{flag.tool}</code> ·{" "}
          {new Date(flag.timestamp).toLocaleString()}
        </p>
        <p className="text-sm">
          Drift kind: <code>{flag.kind}</code>
        </p>
        <p className="rounded-md bg-muted p-3 text-sm break-words">{flag.detail}</p>
        {flag.acknowledged && flag.acknowledgeReason ? (
          <p className="text-sm text-muted-foreground">Acknowledge reason: {flag.acknowledgeReason}</p>
        ) : null}
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {done ? <p className="text-sm text-muted-foreground">{done}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="Reason (optional, recorded with acknowledge)"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className="max-w-sm"
          />
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null || flag.acknowledged}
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
            disabled={busy !== null}
            onClick={() => runAction("accept-as-new-normal")}
          >
            {busy === "accept-as-new-normal" ? "Working…" : "Accept as new normal"}
          </Button>
        </div>
        {flag.acknowledged ? (
          <p className="text-sm text-muted-foreground">
            Acknowledged{flag.acknowledgedAt ? ` ${new Date(flag.acknowledgedAt).toLocaleString()}` : ""}.{" "}
            <a href="/incidents" className="underline">
              View incidents
            </a>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function BaselineDriftList({ flags }: { flags: BaselineDriftFlag[] }) {
  if (flags.length === 0) {
    return (
      <Card>
        <CardContent className="p-8 text-center">
          <p className="font-semibold">No baseline drift flags</p>
          <p className="text-sm text-muted-foreground">
            No agent has drifted from its learned baseline in the telemetry held by the
            current server process. Flags appear here once an agent has 20 tool-call
            events and later activity differs from its baseline.
          </p>
        </CardContent>
      </Card>
    );
  }
  return (
    <div className="space-y-4">
      {flags.map((flag) => (
        <FlagRow key={flag.id} flag={flag} />
      ))}
    </div>
  );
}
