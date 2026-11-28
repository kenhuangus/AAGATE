import { NextResponse } from "next/server";

import {
  clearAlertMute,
  evaluateAlerts,
  getAlertMutes,
  getAlertRules,
  getChannelConfig,
  getDeliveries,
  getQuietHours,
  getStoredAlerts,
  recordDelivery,
  setAlertMute,
  storeAlerts,
  updateAlertRule,
  updateChannelConfig,
  updateQuietHours,
  type Alert,
  type AlertRuleId,
} from "@/lib/alert-manager";
import { deliverAlert } from "@/lib/notifier";
import { getLiveAgents } from "@/lib/telemetry-agent-store";
import { listTelemetry } from "@/lib/telemetry-stream";
import { listKillSwitches } from "@/lib/killswitch";
import { listIncidents } from "@/lib/incidents";

/**
 * Evaluate the current state (live agents, telemetry, kill switches) and
 * return the alerts that fire right now. SSVC/BOD decisions come from
 * incidents where one has been computed.
 */
export async function evaluateCurrentAlerts(): Promise<Alert[]> {
  const [agents, events, killSwitches, rules, mutes, quietHours, incidents] =
    await Promise.all([
      getLiveAgents(),
      listTelemetry(),
      listKillSwitches(),
      getAlertRules(),
      getAlertMutes(),
      getQuietHours(),
      listIncidents(),
    ]);
  const ssvcDecisions: Record<string, string> = {};
  for (const incident of incidents) {
    if (incident.ssvcDecision) {
      ssvcDecisions[incident.agentId] = incident.ssvcDecision.recommended;
    }
  }
  return evaluateAlerts({
    agents: agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      riskScore: agent.riskScore,
      lastCheckIn: agent.lastCheckIn,
    })),
    events,
    killSwitches,
    now: new Date(),
    rules,
    mutes,
    quietHours,
    ssvcDecisions,
  });
}

export async function GET() {
  const [rules, deliveries, alerts, channels, mutes, quietHours] = await Promise.all([
    getAlertRules(),
    getDeliveries(),
    getStoredAlerts(),
    getChannelConfig(),
    getAlertMutes(),
    getQuietHours(),
  ]);
  return NextResponse.json({ rules, deliveries, alerts, channels, mutes, quietHours });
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

  return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
}
