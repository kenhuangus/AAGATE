import { NextResponse } from "next/server";

import {
  acknowledgeCluster,
  dismissCluster,
  findCorrelationCluster,
  getCorrelations,
} from "@/lib/cross-agent-correlation";
import { createIncident } from "@/lib/incidents";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const agentId = url.searchParams.get("agentId");

  const scan = await getCorrelations({
    ...(agentId ? { agentId } : {}),
  });
  return NextResponse.json(scan);
}

type ActionBody = {
  action?: string;
  flagId?: string;
  clusterId?: string;
  reason?: string;
};

export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as ActionBody;

  if (
    body.action !== "acknowledge" &&
    body.action !== "create-incident" &&
    body.action !== "dismiss"
  ) {
    return NextResponse.json(
      {
        error:
          'Unknown action. Use one of: "acknowledge", "create-incident", "dismiss".',
      },
      { status: 400 }
    );
  }
  const clusterId = body.clusterId ?? body.flagId;
  if (typeof clusterId !== "string" || clusterId.trim() === "") {
    return NextResponse.json({ error: "flagId is required." }, { status: 400 });
  }

  const cluster = await findCorrelationCluster(clusterId);
  if (!cluster) {
    return NextResponse.json({ error: `Unknown cluster: ${clusterId}` }, { status: 404 });
  }

  if (body.action === "acknowledge") {
    const acknowledgement = acknowledgeCluster(cluster.id, body.reason?.trim() || undefined);
    const scan = await getCorrelations();
    return NextResponse.json({
      flagId: cluster.id,
      clusterId: cluster.id,
      acknowledged: true,
      acknowledgement,
      counts: scan.counts,
    });
  }

  if (body.action === "dismiss") {
    const dismissal = dismissCluster(cluster.id, body.reason?.trim() || undefined);
    const scan = await getCorrelations();
    return NextResponse.json({
      flagId: cluster.id,
      clusterId: cluster.id,
      dismissed: true,
      dismissal,
      counts: scan.counts,
    });
  }

  // create-incident: the cluster spans agents, so the incident is filed
  // against the first agent in the cluster and carries the full agent
  // list, fingerprint, and sequence in its summary and evidence.
  const incident = await createIncident({
    agentId: cluster.agentIds[0],
    agentName: cluster.agentIds[0],
    type: "cross-agent-correlation",
    severity: "High",
    title: `Cross-agent correlation: ${cluster.agentCount} agents ran the same tool sequence`,
    summary:
      `Agents ${cluster.agentIds.join(", ")} ran the same ordered tool sequence ` +
      `(${cluster.sequence.join(" → ")}) inside the 5-minute correlation window. ` +
      `Fingerprint ${cluster.fingerprint}. First seen ${cluster.firstSeen}, last seen ${cluster.lastSeen}.`,
    aivss: null,
    ssvcDecision: null,
    firstSeen: cluster.firstSeen,
    evidence: {
      logs: [
        `Agents: ${cluster.agentIds.join(", ")}`,
        `Sequence: ${cluster.sequence.join(" → ")}`,
        `Fingerprint: ${cluster.fingerprint}`,
      ],
      signals: [cluster.fingerprint, ...cluster.sequence],
      policyIds: [],
    },
    suggestedRemediation:
      "Check whether the agents were given the same instructions or the same compromised input, quarantine the agents if they acted on it, and review what each agent did after the shared sequence.",
  });
  const scan = await getCorrelations();
  return NextResponse.json({
    flagId: cluster.id,
    clusterId: cluster.id,
    incidentId: incident.id,
    incident,
    counts: scan.counts,
  });
}
