import { NextResponse } from "next/server";

import {
  buildDigestForWeek,
  buildDigestText,
  parseWeekParam,
} from "@/lib/digest";
import { getChannelConfig } from "@/lib/alert-manager";

/**
 * Weekly digest (Phase 4.1).
 *
 * GET /api/digest?week=YYYY-MM-DD — the digest for the week containing
 * that date (snapped to its Monday); default = current week. 400 for an
 * invalid week value.
 * POST /api/digest — send this week's digest through the Phase 3
 * notifier channels, ONLY if at least one is configured. With nothing
 * configured it returns { sent: false } and says delivery is not
 * configured — it never claims the digest was sent. Email is recorded,
 * never sent (no SMTP configured), same as Phase 3 alerts.
 */

export async function GET(request: Request) {
  const url = new URL(request.url);
  const weekParam = url.searchParams.get("week");
  if (weekParam && !parseWeekParam(weekParam)) {
    return NextResponse.json(
      { error: `Invalid week: expected YYYY-MM-DD, got "${weekParam}".` },
      { status: 400 }
    );
  }
  const digest = await buildDigestForWeek(weekParam);
  return NextResponse.json({ digest, text: buildDigestText(digest) });
}

export async function POST(request: Request) {
  const url = new URL(request.url);
  const weekParam = url.searchParams.get("week");
  if (weekParam && !parseWeekParam(weekParam)) {
    return NextResponse.json(
      { error: `Invalid week: expected YYYY-MM-DD, got "${weekParam}".` },
      { status: 400 }
    );
  }
  const digest = await buildDigestForWeek(weekParam);
  const text = buildDigestText(digest);
  const channels = await getChannelConfig();

  const configured =
    Boolean(channels.webhookUrl) ||
    Boolean(channels.slackWebhookUrl) ||
    channels.emailEnabled;
  if (!configured) {
    return NextResponse.json({
      sent: false,
      delivery: "not configured",
      message:
        "Delivery is not configured: no webhook, Slack, or email channel is set. Configure one under Alert settings, then send again.",
      digest,
      text,
    });
  }

  const deliveries: { channel: string; status: string; detail: string }[] = [];
  if (channels.webhookUrl) {
    try {
      const response = await fetch(channels.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, weekLabel: digest.weekLabel }),
      });
      deliveries.push({
        channel: "webhook",
        status: response.ok ? "delivered" : "failed",
        detail: `Webhook POST returned ${response.status}.`,
      });
    } catch (err) {
      deliveries.push({
        channel: "webhook",
        status: "failed",
        detail: `Webhook POST failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  if (channels.slackWebhookUrl) {
    try {
      const response = await fetch(channels.slackWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: `[AAGATE weekly digest — ${digest.weekLabel}]\n${text}` }),
      });
      deliveries.push({
        channel: "slack",
        status: response.ok ? "delivered" : "failed",
        detail: `Slack webhook POST returned ${response.status}.`,
      });
    } catch (err) {
      deliveries.push({
        channel: "slack",
        status: "failed",
        detail: `Slack webhook POST failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  if (channels.emailEnabled) {
    deliveries.push({
      channel: "email",
      status: "queued — no SMTP configured",
      detail: channels.emailAddress
        ? `Email to ${channels.emailAddress} recorded, not sent: no SMTP configured.`
        : "Email recorded, not sent: no SMTP configured and no address set.",
    });
  }

  const sent = deliveries.some((d) => d.status === "delivered");
  return NextResponse.json({ sent, deliveries, digest, text });
}
