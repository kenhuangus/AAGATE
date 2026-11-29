"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { PromptInjectionFlag } from "@/lib/prompt-injection";

const SEVERITY_BADGE: Record<string, string> = {
  high: "border-red-500 text-red-500",
  medium: "border-orange-500 text-orange-500",
  low: "border-emerald-500 text-emerald-500",
};

function FlagRow({ flag }: { flag: PromptInjectionFlag }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function runAction(action: "dismiss" | "create-incident" | "quarantine") {
    setBusy(action);
    setError(null);
    setDone(null);
    try {
      const response = await fetch("/api/prompt-injection", {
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
      } else if (action === "quarantine") {
        setDone(`Agent ${flag.agentId} quarantined.`);
      } else {
        setDone("Flag dismissed.");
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
          <span>{flag.ruleName}</span>
          {flag.dismissed ? <Badge variant="secondary">Dismissed</Badge> : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          Agent <code>{flag.agentId}</code> · tool <code>{flag.tool}</code> ·{" "}
          {flag.eventType} · {new Date(flag.timestamp).toLocaleString()}
        </p>
        <p className="text-sm">
          Rule: <code>{flag.ruleId}</code> · matched field: <code>{flag.field}</code>
        </p>
        <p className="rounded-md bg-muted p-3 font-mono text-sm break-words">{flag.excerpt}</p>
        {flag.dismissed && flag.dismissReason ? (
          <p className="text-sm text-muted-foreground">Dismiss reason: {flag.dismissReason}</p>
        ) : null}
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {done ? <p className="text-sm text-muted-foreground">{done}</p> : null}
        {!flag.dismissed ? (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              placeholder="Reason (optional, recorded with dismiss and quarantine)"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              className="max-w-sm"
            />
            <Button
              variant="destructive"
              size="sm"
              disabled={busy !== null}
              onClick={() => runAction("quarantine")}
            >
              {busy === "quarantine" ? "Working…" : "Quarantine"}
            </Button>
            <Button size="sm" disabled={busy !== null} onClick={() => runAction("create-incident")}>
              {busy === "create-incident" ? "Working…" : "Create incident"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy !== null}
              onClick={() => runAction("dismiss")}
            >
              {busy === "dismiss" ? "Working…" : "Dismiss"}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Dismissed{flag.dismissedAt ? ` ${new Date(flag.dismissedAt).toLocaleString()}` : ""}.{" "}
            <a href="/incidents" className="underline">
              View incidents
            </a>
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function PromptInjectionList({ flags }: { flags: PromptInjectionFlag[] }) {
  if (flags.length === 0) {
    return (
      <Card>
        <CardContent className="p-8 text-center">
          <p className="font-semibold">No prompt injection flags</p>
          <p className="text-sm text-muted-foreground">
            No rule fired on the telemetry in the current server process. Flags appear here
            when a tool call or tool result carries injected instructions.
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
