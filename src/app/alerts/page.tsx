"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriageInbox } from "@/components/alert-triage-inbox";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  Alert,
  AlertMute,
  AlertRule,
  AlertTriageState,
  ChannelConfig,
  DeliveryRecord,
  QuietHours,
  SnoozeDurationHours,
} from "@/lib/alert-manager";

type AlertsData = {
  rules: AlertRule[];
  deliveries: DeliveryRecord[];
  alerts: Alert[];
  triage: AlertTriageState[];
  operator: string;
  channels: ChannelConfig;
  mutes: AlertMute[];
  quietHours: QuietHours;
};

export default function AlertsPage() {
  const [data, setData] = useState<AlertsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [slackWebhookUrl, setSlackWebhookUrl] = useState("");
  const [emailAddress, setEmailAddress] = useState("");
  const [emailEnabled, setEmailEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState("22:00");
  const [quietEnd, setQuietEnd] = useState("07:00");
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [muteAgentId, setMuteAgentId] = useState("");
  const [operator, setOperator] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/alerts");
      if (!response.ok) throw new Error(`Alerts request failed with ${response.status}.`);
      const payload = (await response.json()) as AlertsData;
      setData(payload);
      setWebhookUrl(payload.channels.webhookUrl);
      setSlackWebhookUrl(payload.channels.slackWebhookUrl);
      setEmailAddress(payload.channels.emailAddress);
      setEmailEnabled(payload.channels.emailEnabled);
      setQuietStart(payload.quietHours.start);
      setQuietEnd(payload.quietHours.end);
      setQuietEnabled(payload.quietHours.enabled);
      setOperator(payload.operator ?? "");
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load alert settings.");
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const patch = async (body: Record<string, unknown>, message: string) => {
    setNotice(null);
    setError(null);
    try {
      const response = await fetch("/api/alerts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const payload = (await response.json()) as { error?: string };
        throw new Error(payload.error ?? `Update failed with ${response.status}.`);
      }
      setNotice(message);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update failed.");
    }
  };

  const testRule = async (ruleId: string) => {
    setNotice(null);
    setError(null);
    try {
      const response = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test", ruleId }),
      });
      if (!response.ok) {
        const payload = (await response.json()) as { error?: string };
        throw new Error(payload.error ?? `Test failed with ${response.status}.`);
      }
      const payload = (await response.json()) as { deliveries: DeliveryRecord[] };
      setNotice(
        `Test delivery attempted: ${payload.deliveries.map((d) => `${d.channel}: ${d.status}`).join(", ")}.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Test failed.");
    }
  };

  return (
    <>
      <PageHeader
        title="Alert settings"
        description="Three default rules, per-agent mutes, quiet hours, and delivery channels. Delivery order is webhook, then Slack, then email."
      />
      <div className="grid gap-6">
        {error && <p className="text-sm text-red-500">{error}</p>}
        {notice && <p className="text-sm text-emerald-600">{notice}</p>}

        <AlertTriageInbox
          alerts={data?.alerts ?? []}
          triage={data?.triage ?? []}
          operator={operator}
          onOperatorSave={(name) => patch({ operator: name }, "Operator saved.")}
          onAcknowledge={(alertId, acknowledged) =>
            patch(
              { triage: { alertId, acknowledged } },
              acknowledged ? "Alert acknowledged." : "Acknowledgement cleared."
            )
          }
          onAssign={(alertId, name) =>
            patch({ triage: { alertId, assignedTo: name } }, `Alert assigned to ${name}.`)
          }
          onSnooze={(alertId, hours: SnoozeDurationHours) =>
            patch(
              { triage: { alertId, snoozeHours: hours } },
              `Alert snoozed for ${hours} hour${hours === 1 ? "" : "s"}.`
            )
          }
          onUnsnooze={(alertId) =>
            patch({ triage: { alertId, unsnooze: true } }, "Alert unsnoozed.")
          }
        />

        <Card>
          <CardHeader>
            <CardTitle>Rules</CardTitle>
            <CardDescription>
              An alert carries the agent name, the score or event, the SSVC/BOD
              decision where one exists, and a link to the agent page.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {data?.rules.map((rule) => (
              <div key={rule.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
                <div>
                  <div className="font-medium">{rule.name}</div>
                  <div className="text-sm text-muted-foreground">{rule.description}</div>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant={rule.enabled ? "default" : "secondary"}>
                    {rule.enabled ? "Enabled" : "Disabled"}
                  </Badge>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      patch({ ruleId: rule.id, enabled: !rule.enabled }, `Rule "${rule.name}" updated.`)
                    }
                  >
                    {rule.enabled ? "Disable" : "Enable"}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => testRule(rule.id)}>
                    Test
                  </Button>
                </div>
              </div>
            )) ?? <p className="text-sm text-muted-foreground">Loading…</p>}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Per-agent mute</CardTitle>
            <CardDescription>
              Muted agents do not raise alerts. Leave the mute open-ended, or set
              an expiry in the API.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <Input
                value={muteAgentId}
                onChange={(e) => setMuteAgentId(e.target.value)}
                placeholder="agent id to mute"
                className="w-72"
              />
              <Button
                variant="outline"
                disabled={!muteAgentId.trim()}
                onClick={() =>
                  patch({ mute: { agentId: muteAgentId.trim() } }, `Muted ${muteAgentId.trim()}.`)
                }
              >
                Mute agent
              </Button>
            </div>
            {data?.mutes.map((mute) => (
              <div key={mute.agentId} className="flex items-center justify-between rounded-md border p-3">
                <span className="font-mono text-sm">
                  {mute.agentId}
                  {mute.until ? ` (until ${mute.until})` : " (muted)"}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => patch({ unmuteAgentId: mute.agentId }, `Unmuted ${mute.agentId}.`)}
                >
                  Unmute
                </Button>
              </div>
            ))}
            {data && data.mutes.length === 0 && (
              <p className="text-sm text-muted-foreground">No agents muted.</p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Quiet hours</CardTitle>
            <CardDescription>Alerts are suppressed during quiet hours (UTC).</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap items-end gap-4">
            <div className="space-y-2">
              <Label htmlFor="quiet-start">Start</Label>
              <Input
                id="quiet-start"
                type="time"
                value={quietStart}
                onChange={(e) => setQuietStart(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="quiet-end">End</Label>
              <Input
                id="quiet-end"
                type="time"
                value={quietEnd}
                onChange={(e) => setQuietEnd(e.target.value)}
              />
            </div>
            <Button
              variant="outline"
              onClick={() =>
                patch(
                  { quietHours: { enabled: !quietEnabled, start: quietStart, end: quietEnd } },
                  "Quiet hours updated."
                )
              }
            >
              {quietEnabled ? "Disable quiet hours" : "Enable quiet hours"}
            </Button>
            {quietEnabled && (
              <Button
                variant="outline"
                onClick={() =>
                  patch({ quietHours: { start: quietStart, end: quietEnd } }, "Quiet hours updated.")
                }
              >
                Save times
              </Button>
            )}
            <span className="text-sm text-muted-foreground">
              {quietEnabled ? `Active ${quietStart}–${quietEnd}.` : "Off."}
            </span>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Delivery channels</CardTitle>
            <CardDescription>
              Webhook first, then Slack, then email. Channel URLs are kept in
              memory only — they are never written to git or to the data store.
              Email is never actually sent: no SMTP is configured, so email
              attempts are recorded as “queued — no SMTP configured”.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="webhook-url">Webhook URL</Label>
              <Input
                id="webhook-url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://example.com/aagate-alerts"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="slack-url">Slack webhook URL</Label>
              <Input
                id="slack-url"
                value={slackWebhookUrl}
                onChange={(e) => setSlackWebhookUrl(e.target.value)}
                placeholder="https://hooks.slack.com/services/…"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="email-address">Email address</Label>
              <Input
                id="email-address"
                value={emailAddress}
                onChange={(e) => setEmailAddress(e.target.value)}
                placeholder="ops@example.com"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                onClick={() =>
                  patch(
                    { channels: { webhookUrl, slackWebhookUrl, emailEnabled, emailAddress } },
                    "Channels saved."
                  )
                }
              >
                Save channels
              </Button>
              <Button variant="outline" onClick={() => setEmailEnabled((v) => !v)}>
                Email {emailEnabled ? "enabled" : "disabled"}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent deliveries</CardTitle>
            <CardDescription>Latest delivery attempts, newest first.</CardDescription>
          </CardHeader>
          <CardContent>
            {!data || data.deliveries.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No deliveries yet. Use Test on a rule to attempt one.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Rule</TableHead>
                    <TableHead>Channel</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.deliveries.slice(0, 50).map((delivery) => (
                    <TableRow key={delivery.id}>
                      <TableCell className="whitespace-nowrap">
                        {new Date(delivery.attemptedAt).toLocaleString()}
                      </TableCell>
                      <TableCell>{delivery.ruleId}</TableCell>
                      <TableCell>{delivery.channel}</TableCell>
                      <TableCell>
                        <Badge
                          variant={
                            delivery.status === "delivered"
                              ? "default"
                              : delivery.status === "failed"
                                ? "destructive"
                                : "secondary"
                          }
                        >
                          {delivery.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-sm">{delivery.detail}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
