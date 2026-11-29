import { NextResponse } from "next/server";

import {
  acceptFlagSignature,
  acknowledgeFlag,
  DRIFT_KINDS,
  DRIFT_SEVERITIES,
  findBaselineFlag,
  getBaselines,
  type DriftKind,
  type DriftSeverity,
} from "@/lib/baselines";
import { createIncident, type IncidentSeverity } from "@/lib/incidents";

const INCIDENT_SEVERITY: Record<DriftSeverity, IncidentSeverity> = {
  high: "High",
  medium: "Medium",
  low: "Low",
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const agentId = url.searchParams.get("agentId");
  const severity = url.searchParams.get("severity");
  const kind = url.searchParams.get("kind");

  if (severity !== null && !(DRIFT_SEVERITIES as string[]).includes(severity)) {
    return NextResponse.json(
      { error: `Unknown severity: ${severity}. Use one of: high, medium, low.` },
      { status: 400 }
    );
  }
  if (kind !== null && !(DRIFT_KINDS as string[]).includes(kind)) {
    return NextResponse.json(
      { error: `Unknown kind: ${kind}. Use one of: ${DRIFT_KINDS.join(", ")}.` },
      { status: 400 }
    );
  }

  const scan = await getBaselines({
    ...(agentId ? { agentId } : {}),
    ...(severity ? { severity: severity as DriftSeverity } : {}),
    ...(kind ? { kind: kind as DriftKind } : {}),
  });
  return NextResponse.json(scan);
}

type ActionBody = {
  action?: string;
  flagId?: string;
  reason?: string;
};

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as ActionBody;

  if (
    body.action !== "acknowledge" &&
    body.action !== "create-incident" &&
    body.action !== "accept-as-new-normal"
  ) {
    return NextResponse.json(
      {
        error:
          'Unknown action. Use one of: "acknowledge", "create-incident", "accept-as-new-normal".',
      },
      { status: 400 }
    );
  }
  if (typeof body.flagId !== "string" || body.flagId.trim() === "") {
    return NextResponse.json({ error: "flagId is required." }, { status: 400 });
  }

  const flag = await findBaselineFlag(body.flagId);
  if (!flag) {
    return NextResponse.json({ error: `Unknown flag: ${body.flagId}` }, { status: 404 });
  }

  if (body.action === "acknowledge") {
    const acknowledgement = acknowledgeFlag(flag.id, body.reason?.trim() || undefined);
    const scan = await getBaselines();
    return NextResponse.json({
      flagId: flag.id,
      acknowledged: true,
      acknowledgement,
      counts: scan.counts,
    });
  }

  if (body.action === "accept-as-new-normal") {
    // Explicit operator action only, never automatic. The accepted
    // signature is folded into evaluation, so the same drift re-scanned
    // no longer flags.
    const signature = acceptFlagSignature(flag.signature);
    const scan = await getBaselines();
    return NextResponse.json({ flagId: flag.id, accepted: true, signature, counts: scan.counts });
  }

  const incident = await createIncident({
    agentId: flag.agentId,
    agentName: flag.agentId,
    type: "baseline-drift",
    severity: INCIDENT_SEVERITY[flag.severity],
    title: `Baseline drift: ${flag.kindLabel} (${flag.tool})`,
    summary:
      `Agent ${flag.agentId} drifted from its learned baseline: ${flag.detail} ` +
      `Drift kind ${flag.kind}, severity ${flag.severity}, first seen ${flag.timestamp}.`,
    aivss: null,
    ssvcDecision: null,
    firstSeen: flag.timestamp,
    evidence: {
      logs: [flag.detail],
      signals: [flag.kind, flag.tool],
      policyIds: [],
    },
    suggestedRemediation:
      "Review what the agent did after the drift, check whether the new behaviour is intended, and either accept it as the new normal from the Baseline Profiler or restrict the tool.",
  });
  return NextResponse.json({ flagId: flag.id, incidentId: incident.id, incident });
}
