"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { Alert } from "@/lib/alert-manager";
import {
  SNOOZE_DURATIONS,
  isAlertSnoozed,
  type AlertTriageState,
  type SnoozeDurationHours,
} from "@/lib/alert-triage";

export type AlertTriageInboxProps = {
  alerts: Alert[];
  triage: AlertTriageState[];
  /** Current operator name; "Assign to me" assigns to this name. */
  operator: string;
  onOperatorSave: (operator: string) => void;
  onAcknowledge: (alertId: string, acknowledged: boolean) => void;
  onAssign: (alertId: string, operator: string) => void;
  onSnooze: (alertId: string, hours: SnoozeDurationHours) => void;
  onUnsnooze: (alertId: string) => void;
};

function severityVariant(severity: Alert["severity"]): "default" | "secondary" | "destructive" {
  if (severity === "Critical" || severity === "High") return "destructive";
  if (severity === "Medium") return "default";
  return "secondary";
}

/**
 * Alert triage inbox: the active list (snoozed alerts excluded until their
 * snooze expires) plus a snoozed list. Pure rendering over props — the
 * page owns fetching and PATCH calls — so it renders to a string in tests
 * without a DOM.
 */
export function AlertTriageInbox({
  alerts,
  triage,
  operator,
  onOperatorSave,
  onAcknowledge,
  onAssign,
  onSnooze,
  onUnsnooze,
}: AlertTriageInboxProps) {
  const [operatorInput, setOperatorInput] = useState(operator);
  const now = new Date();
  const triageById = new Map(triage.map((t) => [t.alertId, t]));
  const active = alerts.filter((alert) => !isAlertSnoozed(triageById.get(alert.id), now));
  const snoozed = alerts.filter((alert) => isAlertSnoozed(triageById.get(alert.id), now));

  const renderAlert = (alert: Alert, isSnoozedRow: boolean) => {
    const state = triageById.get(alert.id);
    return (
      <div key={alert.id} className="space-y-2 rounded-md border p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={severityVariant(alert.severity)}>{alert.severity}</Badge>
          <span className="font-medium">{alert.ruleName}</span>
          <span className="text-sm text-muted-foreground">
            {alert.agentName} · {new Date(alert.createdAt).toLocaleString()}
          </span>
        </div>
        <p className="text-sm">{alert.message}</p>
        <div className="flex flex-wrap items-center gap-2">
          {state?.acknowledged && <Badge variant="secondary">Acknowledged</Badge>}
          {state?.assignedTo && <Badge variant="secondary">{`Assigned to ${state.assignedTo}`}</Badge>}
          {state?.snoozedUntil && isAlertSnoozed(state, now) && (
            <Badge variant="secondary">
              {`Snoozed until ${new Date(state.snoozedUntil).toLocaleString()}`}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onAcknowledge(alert.id, !state?.acknowledged)}
          >
            {state?.acknowledged ? "Unacknowledge" : "Acknowledge"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!operator.trim()}
            onClick={() => onAssign(alert.id, operator)}
          >
            Assign to me
          </Button>
          {isSnoozedRow ? (
            <Button variant="outline" size="sm" onClick={() => onUnsnooze(alert.id)}>
              Unsnooze
            </Button>
          ) : (
            SNOOZE_DURATIONS.map((hours) => (
              <Button
                key={hours}
                variant="outline"
                size="sm"
                onClick={() => onSnooze(alert.id, hours)}
              >
                {`Snooze ${hours}h`}
              </Button>
            ))
          )}
        </div>
      </div>
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Alert triage inbox</CardTitle>
        <CardDescription>
          Acknowledge an alert, assign it to the current operator, or snooze
          it for 1, 4, or 24 hours. Snoozed alerts leave the active list and
          return automatically when the snooze expires.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-2">
            <Label htmlFor="current-operator">Current operator</Label>
            <Input
              id="current-operator"
              value={operatorInput}
              onChange={(e) => setOperatorInput(e.target.value)}
              placeholder="operator name"
              className="w-64"
            />
          </div>
          <Button variant="outline" onClick={() => onOperatorSave(operatorInput)}>
            Save operator
          </Button>
          {!operator.trim() && (
            <span className="text-sm text-muted-foreground">
              Enter an operator name to enable “Assign to me”.
            </span>
          )}
        </div>

        <div className="space-y-3">
          <h3 className="font-medium">Active alerts</h3>
          {active.map((alert) => renderAlert(alert, false))}
          {active.length === 0 && (
            <p className="text-sm text-muted-foreground">No active alerts.</p>
          )}
        </div>

        <div className="space-y-3">
          <h3 className="font-medium">Snoozed alerts</h3>
          {snoozed.map((alert) => renderAlert(alert, true))}
          {snoozed.length === 0 && (
            <p className="text-sm text-muted-foreground">No snoozed alerts.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
