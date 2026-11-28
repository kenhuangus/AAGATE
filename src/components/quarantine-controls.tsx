"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { quarantineAgentAction, restoreAgentAction } from "@/actions/killswitch";

type QuarantineState = {
  reason: string;
  activatedAt: string;
} | null;

export function QuarantineControls({
  agentId,
  agentName,
  quarantine,
}: {
  agentId: string;
  agentName: string;
  quarantine: QuarantineState;
}) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleQuarantine = () => {
    setError(null);
    startTransition(async () => {
      try {
        await quarantineAgentAction(agentId, agentName, reason);
        setReason("");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Quarantine failed.");
      }
    });
  };

  const handleRestore = () => {
    setError(null);
    startTransition(async () => {
      try {
        await restoreAgentAction(agentId, agentName);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Restore failed.");
      }
    });
  };

  if (quarantine) {
    return (
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Badge variant="destructive">Quarantined</Badge>
          <span className="text-sm text-muted-foreground">
            Since {new Date(quarantine.activatedAt).toLocaleString()}
          </span>
        </div>
        <p className="text-sm">Reason: {quarantine.reason}</p>
        <p className="text-sm text-muted-foreground">
          The tool gateway denies all tool calls from this agent while it is quarantined.
        </p>
        <Button onClick={handleRestore} disabled={isPending}>
          {isPending ? "Restoring…" : "Restore agent"}
        </Button>
        {error && <p className="text-sm text-red-500">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor="quarantine-reason">Reason for quarantine</Label>
        <Input
          id="quarantine-reason"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="e.g. Suspected data exfiltration"
        />
      </div>
      <Button variant="destructive" onClick={handleQuarantine} disabled={isPending || reason.trim().length === 0}>
        {isPending ? "Quarantining…" : "Quarantine agent"}
      </Button>
      {error && <p className="text-sm text-red-500">{error}</p>}
    </div>
  );
}
