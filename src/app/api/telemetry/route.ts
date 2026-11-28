import { NextResponse } from "next/server";

import {
  publishTelemetry,
  listTelemetry,
  resetTelemetry,
  type TelemetryEvent,
} from "@/lib/telemetry-stream";
import { evaluateCurrentAlerts } from "@/app/api/alerts/route";
import {
  getChannelConfig,
  storeAlerts,
  recordDelivery,
} from "@/lib/alert-manager";
import { deliverAlert } from "@/lib/notifier";

export async function GET() {
  const events = await listTelemetry();
  return NextResponse.json({ events });
}

export async function POST(request: Request) {
  const payload = (await request.json()) as TelemetryEvent;

  if (!payload?.eventType || !payload?.timestamp) {
    return NextResponse.json({ error: "Invalid telemetry event" }, { status: 400 });
  }

  await publishTelemetry(payload);

  // Alert evaluation runs after ingest and never blocks or fails it.
  // New alerts are stored; delivery is attempted only when at least one
  // channel is configured, so an unconfigured dashboard stays quiet.
  try {
    const alerts = await evaluateCurrentAlerts();
    const added = await storeAlerts(alerts);
    if (added.length > 0) {
      const channels = await getChannelConfig();
      if (channels.webhookUrl || channels.slackWebhookUrl || channels.emailEnabled) {
        for (const alert of added) {
          const attempts = await deliverAlert(alert, channels);
          for (const delivery of attempts) await recordDelivery(delivery);
        }
      }
    }
  } catch {
    // Telemetry ingest already succeeded; alerting must not undo that.
  }

  return NextResponse.json({ status: "queued" }, { status: 202 });
}

export async function DELETE() {
  await resetTelemetry();
  return NextResponse.json({ status: "reset" });
}
