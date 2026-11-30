import { beforeEach, describe, expect, it } from "vitest";
import { GET as correlationsGet, POST as correlationsPost } from "@/app/api/correlations/route";
import {
  DELETE as telemetryDelete,
  POST as telemetryPost,
} from "@/app/api/telemetry/route";
import { resetCorrelationState, fingerprintFor } from "@/lib/cross-agent-correlation";
import { getIncident, listIncidents, resetIncidents } from "@/lib/incidents";

const SEQ = ["web_search", "http.fetch", "file.write"];
const OTHER = ["shell.exec", "db.query"];

function telemetryRequest(event: Record<string, unknown>) {
  return new Request("http://localhost/api/telemetry", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
}

async function postTelemetry(event: Record<string, unknown>) {
  const response = await telemetryPost(telemetryRequest(event));
  expect(response.status).toBe(202);
}

async function seedSequence(agentId: string, sequence: string[], startMinute: number) {
  for (let i = 0; i < sequence.length; i++) {
    await postTelemetry({
      eventType: "tool.invocation",
      timestamp: `2026-11-29T10:${String(startMinute + i).padStart(2, "0")}:00.000Z`,
      payload: { agentId, tool: sequence[i] },
    });
  }
}

async function getScan(query = "") {
  const response = await correlationsGet(
    new Request(`http://localhost/api/correlations${query}`)
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    clusters: Array<{
      id: string;
      fingerprint: string;
      sequence: string[];
      agentIds: string[];
      agentCount: number;
      firstSeen: string;
      lastSeen: string;
      severity: string;
      acknowledged: boolean;
      dismissed: boolean;
    }>;
    counts: { total: number; acknowledged: number; dismissed: number; active: number; agentsInvolved: number };
  };
}

function actionRequest(body: Record<string, unknown>) {
  return new Request("http://localhost/api/correlations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function seedCluster() {
  await seedSequence("corr-agent-a", SEQ, 0);
  await seedSequence("corr-agent-b", SEQ, 0);
  await seedSequence("corr-agent-c", SEQ, 1);
  await seedSequence("corr-agent-d", OTHER, 0);
  const scan = await getScan();
  expect(scan.clusters).toHaveLength(1);
  return scan.clusters[0];
}

beforeEach(async () => {
  await telemetryDelete();
  resetCorrelationState();
  await resetIncidents();
});

describe("GET /api/correlations", () => {
  it("returns an empty list and zero counts when nothing correlates", async () => {
    await seedSequence("corr-agent-a", SEQ, 0);
    const scan = await getScan();
    expect(scan.clusters).toEqual([]);
    expect(scan.counts).toEqual({
      total: 0,
      acknowledged: 0,
      dismissed: 0,
      active: 0,
      agentsInvolved: 0,
    });
  });

  it("returns exactly one cluster for three agents on the same sequence, and none for a fourth on a different sequence", async () => {
    const cluster = await seedCluster();
    expect(cluster.fingerprint).toBe(fingerprintFor(SEQ));
    expect(cluster.sequence).toEqual(SEQ);
    expect(cluster.agentIds).toEqual(["corr-agent-a", "corr-agent-b", "corr-agent-c"]);
    expect(cluster.agentCount).toBe(3);
    expect(cluster.severity).toBe("high");
  });

  it("filters by agentId", async () => {
    await seedCluster();
    const scan = await getScan("?agentId=corr-agent-d");
    expect(scan.clusters).toEqual([]);
    expect(scan.counts.total).toBe(1);
    const inCluster = await getScan("?agentId=corr-agent-b");
    expect(inCluster.clusters).toHaveLength(1);
  });
});

describe("POST /api/correlations", () => {
  it("400s on an unknown action", async () => {
    const response = await correlationsPost(actionRequest({ action: "explode", flagId: "cc-x" }));
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toMatch(/Unknown action/);
  });

  it("400s when flagId is missing", async () => {
    const response = await correlationsPost(actionRequest({ action: "acknowledge" }));
    expect(response.status).toBe(400);
    const empty = await correlationsPost(actionRequest({ action: "dismiss", flagId: "   " }));
    expect(empty.status).toBe(400);
  });

  it("404s on an unknown cluster id", async () => {
    const response = await correlationsPost(
      actionRequest({ action: "acknowledge", flagId: "cc-does-not-exist" })
    );
    expect(response.status).toBe(404);
  });

  it("acknowledges a cluster and returns updated counts", async () => {
    const cluster = await seedCluster();
    const response = await correlationsPost(
      actionRequest({ action: "acknowledge", flagId: cluster.id, reason: "same runbook" })
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      acknowledged: boolean;
      counts: { total: number; acknowledged: number; active: number };
    };
    expect(payload.acknowledged).toBe(true);
    expect(payload.counts).toEqual(
      expect.objectContaining({ total: 1, acknowledged: 1, active: 0 })
    );
    const scan = await getScan();
    expect(scan.clusters[0].acknowledged).toBe(true);
    expect(scan.counts.acknowledged).toBe(1);
  });

  it("dismisses a cluster and returns updated counts", async () => {
    const cluster = await seedCluster();
    const response = await correlationsPost(
      actionRequest({ action: "dismiss", flagId: cluster.id, reason: "benign rollout" })
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      dismissed: boolean;
      counts: { total: number; dismissed: number; active: number };
    };
    expect(payload.dismissed).toBe(true);
    expect(payload.counts).toEqual(
      expect.objectContaining({ total: 1, dismissed: 1, active: 0 })
    );
    const scan = await getScan();
    expect(scan.clusters[0].dismissed).toBe(true);
  });

  it("creates a cross-agent-correlation incident against the first agent, carrying the full cluster", async () => {
    const cluster = await seedCluster();
    const response = await correlationsPost(
      actionRequest({ action: "create-incident", flagId: cluster.id })
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      incidentId: string;
      counts: { total: number };
      incident: { type: string; agentId: string; severity: string; summary: string };
    };
    expect(payload.counts.total).toBe(1);
    const incident = await getIncident(payload.incidentId);
    expect(incident).toBeDefined();
    expect(incident?.type).toBe("cross-agent-correlation");
    expect(incident?.agentId).toBe("corr-agent-a");
    expect(incident?.severity).toBe("High");
    expect(incident?.summary).toContain("corr-agent-a");
    expect(incident?.summary).toContain("corr-agent-b");
    expect(incident?.summary).toContain("corr-agent-c");
    expect(incident?.summary).toContain(cluster.fingerprint);
    expect(incident?.summary).toContain("web_search → http.fetch → file.write");
    expect(incident?.evidence.signals).toContain(cluster.fingerprint);
    const incidents = await listIncidents();
    expect(incidents.some((i) => i.id === payload.incidentId)).toBe(true);
  });

  it("accepts clusterId as the id field too", async () => {
    const cluster = await seedCluster();
    const response = await correlationsPost(
      actionRequest({ action: "acknowledge", clusterId: cluster.id })
    );
    expect(response.status).toBe(200);
  });
});
