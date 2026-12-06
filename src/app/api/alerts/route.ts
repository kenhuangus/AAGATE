import { NextResponse } from "next/server";

import {
  assignAlert,
  clearAlertMute,
  clearAlertSnooze,
  evaluateCurrentAlerts,
  getAlertMutes,
  getAlertRules,
  getChannelConfig,
  getCurrentOperator,
  getDeliveries,
  getQuietHours,
  getStoredAlerts,
  getTriageState,
  getTriageStates,
  recordDelivery,
  setAlertAcknowledged,
  setAlertMute,
  setCurrentOperator,
  snoozeAlert,
  updateAlertRule,
  updateChannelConfig,
  updateQuietHours,
  type AlertRuleId,
} from "@/lib/alert-manager";
import { deliverAlert } from "@/lib/notifier";
import { getLiveAgents } from "@/lib/telemetry-agent-store";

export async function GET() {
  const [rules, deliveries, alerts, channels, mutes, quietHours, triage, operator] =
    await Promise.all([
      getAlertRules(),
      getDeliveries(),
      getStoredAlerts(),
      getChannelConfig(),
      getAlertMutes(),
      getQuietHours(),
      getTriageStates(),
      getCurrentOperator(),
    ]);
  return NextResponse.json({ rules, deliveries, alerts, channels, mutes, quietHours, triage, operator });
}

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    ruleId?: AlertRuleId;
  };

  if (body.action !== "test") {
    return NextResponse.json({ error: "Unknown action. Use { action: \"test\", ruleId }." }, { status: 400 });
  }

  const [rules, channels] = await Promise.all([getAlertRules(), getChannelConfig()]);
  const rule = body.ruleId ? rules.find((r) => r.id === body.ruleId) : undefined;
  if (body.ruleId && !rule) {
    return NextResponse.json({ error: `Unknown rule: ${body.ruleId}` }, { status: 400 });
  }

  let alerts = await evaluateCurrentAlerts();
  if (body.ruleId) alerts = alerts.filter((alert) => alert.ruleId === body.ruleId);

  // A test trigger always produces a delivery record, even when nothing
  // currently fires: the test alert is clearly labelled as a test.
  if (alerts.length === 0) {
    const testRule = rule ?? rules[0];
    const agents = await getLiveAgents();
    const agent = agents[0];
    alerts = [
      {
        id: `test:${testRule.id}:${Date.now()}`,
        ruleId: testRule.id,
        ruleName: testRule.name,
        agentId: agent?.id ?? "test-agent",
        agentName: agent?.name ?? "Test agent",
        severity: "Medium",
        message: `Test alert for rule "${testRule.name}". No live alert is firing right now.`,
        link: agent ? `/agent/${agent.id}` : "/incidents",
        createdAt: new Date().toISOString(),
        test: true,
      },
    ];
  }

  const deliveries = [];
  for (const alert of alerts) {
    const attempt = await deliverAlert(alert, channels);
    for (const delivery of attempt) {
      await recordDelivery(delivery);
      deliveries.push(delivery);
    }
  }

  return NextResponse.json({ alerts, deliveries });
}

export async function PATCH(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    ruleId?: AlertRuleId;
    enabled?: boolean;
    mute?: { agentId: string; until?: string };
    unmuteAgentId?: string;
    quietHours?: { enabled?: boolean; start?: string; end?: string };
    channels?: { webhookUrl?: string; slackWebhookUrl?: string; emailEnabled?: boolean; emailAddress?: string };
    operator?: string;
    triage?: {
      alertId: string;
      acknowledged?: boolean;
      assignedTo?: string;
      snoozeHours?: number;
      unsnooze?: boolean;
    };
  };

  if (body.ruleId && typeof body.enabled === "boolean") {
    const rule = await updateAlertRule(body.ruleId, { enabled: body.enabled });
    if (!rule) return NextResponse.json({ error: `Unknown rule: ${body.ruleId}` }, { status: 400 });
    return NextResponse.json({ rule });
  }

  if (body.mute?.agentId) {
    const mutes = await setAlertMute(body.mute);
    return NextResponse.json({ mutes });
  }

  if (body.unmuteAgentId) {
    const mutes = await clearAlertMute(body.unmuteAgentId);
    return NextResponse.json({ mutes });
  }

  if (body.quietHours) {
    const quietHours = await updateQuietHours(body.quietHours);
    return NextResponse.json({ quietHours });
  }

  if (body.channels) {
    const channels = await updateChannelConfig(body.channels);
    return NextResponse.json({ channels });
  }

  if (typeof body.operator === "string") {
    const operator = await setCurrentOperator(body.operator);
    return NextResponse.json({ operator });
  }

  if (body.triage?.alertId) {
    const { alertId, acknowledged, assignedTo, snoozeHours, unsnooze } = body.triage;
    let state = await getTriageState(alertId);
    if (typeof acknowledged === "boolean") {
      state = await setAlertAcknowledged(alertId, acknowledged);
    }
    if (typeof assignedTo === "string") {
      state = await assignAlert(alertId, assignedTo);
    }
    if (typeof snoozeHours === "number") {
      const snoozed = await snoozeAlert(alertId, snoozeHours);
      if (!snoozed) {
        return NextResponse.json({ error: "Snooze must be 1, 4, or 24 hours." }, { status: 400 });
      }
      state = snoozed;
    }
    if (unsnooze) {
      const cleared = await clearAlertSnooze(alertId);
      if (cleared) state = cleared;
    }
    if (!state) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
    const triage = await getTriageStates();
    return NextResponse.json({ triage });
  }

  return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
}
