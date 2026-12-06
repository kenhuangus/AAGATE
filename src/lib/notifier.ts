/**
 * Alert delivery: webhook -> Slack -> email, in that order.
 *
 * Webhook posts JSON to the configured URL; Slack posts to the configured
 * Slack webhook URL. Email is NEVER sent: no SMTP is configured in this
 * repo, so the email channel only records a delivery attempt with status
 * "queued — no SMTP configured". A fetch implementation can be injected
 * for tests; the default is the global fetch.
 */

import { randomUUID } from "crypto";

import type { Alert, ChannelConfig, DeliveryRecord } from "@/lib/alert-manager";

export type FetchFn = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;

const defaultFetch: FetchFn = async (url, init) => {
  const response = await fetch(url, init);
  return { ok: response.ok, status: response.status };
};

function deliveryRecord(
  alert: Alert,
  channel: DeliveryRecord["channel"],
  status: DeliveryRecord["status"],
  detail: string
): DeliveryRecord {
  return {
    id: randomUUID(),
    alertId: alert.id,
    ruleId: alert.ruleId,
    channel,
    status,
    detail,
    attemptedAt: new Date().toISOString(),
  };
}

function alertPayload(alert: Alert): Record<string, unknown> {
  return {
    ruleId: alert.ruleId,
    ruleName: alert.ruleName,
    agentId: alert.agentId,
    agentName: alert.agentName,
    severity: alert.severity,
    message: alert.message,
    ...(typeof alert.score === "number" ? { score: alert.score } : {}),
    ...(alert.ssvcDecision ? { ssvcDecision: alert.ssvcDecision } : {}),
    link: alert.link,
    createdAt: alert.createdAt,
    ...(alert.test ? { test: true } : {}),
  };
}

async function attemptWebhook(
  alert: Alert,
  url: string,
  fetchFn: FetchFn
): Promise<DeliveryRecord> {
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(alertPayload(alert)),
    });
    return deliveryRecord(
      alert,
      "webhook",
      response.ok ? "delivered" : "failed",
      response.ok
        ? `Webhook POST to ${url} returned ${response.status}.`
        : `Webhook POST to ${url} returned ${response.status}.`
    );
  } catch (err) {
    return deliveryRecord(
      alert,
      "webhook",
      "failed",
      `Webhook POST to ${url} failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function attemptSlack(
  alert: Alert,
  url: string,
  fetchFn: FetchFn
): Promise<DeliveryRecord> {
  const text = `[AAGATE] ${alert.ruleName}: ${alert.message} ${alert.link}`;
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    return deliveryRecord(
      alert,
      "slack",
      response.ok ? "delivered" : "failed",
      response.ok
        ? `Slack webhook POST returned ${response.status}.`
        : `Slack webhook POST returned ${response.status}.`
    );
  } catch (err) {
    return deliveryRecord(
      alert,
      "slack",
      "failed",
      `Slack webhook POST failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function attemptEmail(alert: Alert, channels: ChannelConfig): DeliveryRecord {
  return deliveryRecord(
    alert,
    "email",
    "queued — no SMTP configured",
    channels.emailAddress
      ? `Email to ${channels.emailAddress} recorded, not sent: no SMTP configured.`
      : "Email recorded, not sent: no SMTP configured and no address set."
  );
}

/**
 * Attempt delivery of one alert, webhook first, then Slack, then email.
 * Channels with no URL configured (or email disabled) are skipped, except
 * that when nothing is configured at all a single "none" record is returned
 * so the attempt is visible in the delivery log.
 */
export async function deliverAlert(
  alert: Alert,
  channels: ChannelConfig,
  fetchFn: FetchFn = defaultFetch
): Promise<DeliveryRecord[]> {
  const deliveries: DeliveryRecord[] = [];

  if (channels.webhookUrl) {
    deliveries.push(await attemptWebhook(alert, channels.webhookUrl, fetchFn));
  }
  if (channels.slackWebhookUrl) {
    deliveries.push(await attemptSlack(alert, channels.slackWebhookUrl, fetchFn));
  }
  if (channels.emailEnabled) {
    deliveries.push(attemptEmail(alert, channels));
  }

  if (deliveries.length === 0) {
    deliveries.push(
      deliveryRecord(
        alert,
        "none",
        "skipped — no channel configured",
        "No webhook, Slack, or email channel is configured, so nothing was sent."
      )
    );
  }

  return deliveries;
}
