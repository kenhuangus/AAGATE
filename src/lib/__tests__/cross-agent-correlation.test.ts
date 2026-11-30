import { beforeEach, describe, expect, it } from "vitest";
import {
  acknowledgeCluster,
  clusterIdFor,
  dismissCluster,
  fingerprintFor,
  findCorrelationCluster,
  getCorrelations,
  resetCorrelationState,
} from "@/lib/cross-agent-correlation";
import {
  publishTelemetry,
  resetTelemetry,
  type TelemetryEvent,
} from "@/lib/telemetry-stream";

const SEQ = ["web_search", "http.fetch", "file.write"];

function toolEvent(
  agentId: string,
  tool: string,
  timestamp: string,
  eventType = "tool.invocation"
): TelemetryEvent {
  return { eventType, timestamp, payload: { agentId, tool } };
}

/** One agent running a sequence, one tool call per minute from `start`. */
function sequenceEvents(
  agentId: string,
  sequence: string[],
  startMinute: number,
  day = "2026-11-29T10"
): TelemetryEvent[] {
  return sequence.map((tool, i) =>
    toolEvent(agentId, tool, `${day}:${String(startMinute + i).padStart(2, "0")}:00.000Z`)
  );
}

async function seed(events: TelemetryEvent[]) {
  for (const event of events) await publishTelemetry(event);
}

beforeEach(async () => {
  await resetTelemetry();
  resetCorrelationState();
});

describe("fingerprintFor / clusterIdFor", () => {
  it("hashes the joined sequence with sha256, and order changes the hash", () => {
    const forward = fingerprintFor(SEQ);
    expect(forward).toHaveLength(64);
    expect(forward).toBe(fingerprintFor(SEQ));
    expect(fingerprintFor(["file.write", "http.fetch", "web_search"])).not.toBe(forward);
    expect(fingerprintFor(["web_search", "http.fetch"])).not.toBe(forward);
  });

  it("prefixes cluster ids with cc- and derives them from fingerprint + firstSeen", () => {
    const id = clusterIdFor("abc", "2026-11-29T10:00:00.000Z");
    expect(id.startsWith("cc-")).toBe(true);
    expect(id).toBe(clusterIdFor("abc", "2026-11-29T10:00:00.000Z"));
    expect(id).not.toBe(clusterIdFor("abc", "2026-11-29T10:01:00.000Z"));
  });
});

describe("clustering", () => {
  it("clusters two agents with identical sequences into exactly one alert", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 0),
    ]);
    const { clusters, counts } = await getCorrelations();
    expect(clusters).toHaveLength(1);
    expect(counts).toEqual({
      total: 1,
      acknowledged: 0,
      dismissed: 0,
      active: 1,
      agentsInvolved: 2,
    });
    const cluster = clusters[0];
    expect(cluster.fingerprint).toBe(fingerprintFor(SEQ));
    expect(cluster.sequence).toEqual(SEQ);
    expect(cluster.agentIds).toEqual(["agent-a", "agent-b"]);
    expect(cluster.agentCount).toBe(2);
    expect(cluster.severity).toBe("high");
    expect(cluster.firstSeen).toBe("2026-11-29T10:00:00.000Z");
    expect(cluster.lastSeen).toBe("2026-11-29T10:02:00.000Z");
    expect(cluster.id).toBe(clusterIdFor(cluster.fingerprint, cluster.firstSeen));
    expect(cluster.acknowledged).toBe(false);
    expect(cluster.dismissed).toBe(false);
  });

  it("does not cluster agents with different sequences", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", ["web_search", "http.fetch", "shell.exec"], 0),
    ]);
    const { clusters, counts } = await getCorrelations();
    expect(clusters).toEqual([]);
    expect(counts.total).toBe(0);
  });

  it("keeps arrival order when two agents share one timestamp per tool call", async () => {
    // Same-millisecond events (a batched OTLP export, fast sequential
    // calls): listTelemetry() returns newest-first, so without the
    // arrival-order reverse the sequence fingerprints backwards.
    const at = "2026-11-29T10:00:00.000Z";
    await seed([
      ...SEQ.map((tool) => toolEvent("agent-a", tool, at)),
      ...SEQ.map((tool) => toolEvent("agent-b", tool, at)),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].sequence).toEqual(SEQ);
    expect(clusters[0].fingerprint).toBe(fingerprintFor(SEQ));
  });

  it("does not cluster the same tools in a different order", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", ["file.write", "http.fetch", "web_search"], 0),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toEqual([]);
  });

  it("never alerts on a single agent, however long its sequence", async () => {
    await seed(sequenceEvents("agent-a", [...SEQ, "shell.exec", "db.query"], 0));
    const { clusters } = await getCorrelations();
    expect(clusters).toEqual([]);
  });

  it("never alerts on a 1-tool sequence shared by two agents", async () => {
    await seed([
      ...sequenceEvents("agent-a", ["web_search"], 0),
      ...sequenceEvents("agent-b", ["web_search"], 0),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toEqual([]);
  });

  it("produces exactly one alert for three agents in one cluster", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 1),
      ...sequenceEvents("agent-c", SEQ, 2),
    ]);
    const { clusters, counts } = await getCorrelations();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].agentIds).toEqual(["agent-a", "agent-b", "agent-c"]);
    expect(clusters[0].agentCount).toBe(3);
    expect(counts.agentsInvolved).toBe(3);
  });

  it("produces one cluster per distinct shared sequence", async () => {
    const other = ["shell.exec", "db.query"];
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 0),
      ...sequenceEvents("agent-c", other, 0),
      ...sequenceEvents("agent-d", other, 0),
    ]);
    const { clusters, counts } = await getCorrelations();
    expect(clusters).toHaveLength(2);
    expect(counts.total).toBe(2);
    expect(counts.agentsInvolved).toBe(4);
  });

  it("reads the tool from payload.tool as an object and from payload.action", async () => {
    await seed([
      {
        eventType: "tool.decision",
        timestamp: "2026-11-29T10:00:00.000Z",
        payload: { agentId: "agent-a", tool: { name: "web_search" } },
      },
      {
        eventType: "tool.invocation",
        timestamp: "2026-11-29T10:01:00.000Z",
        payload: { agentId: "agent-a", action: "http.fetch" },
      },
      {
        eventType: "tool.decision",
        timestamp: "2026-11-29T10:02:00.000Z",
        payload: { agentId: "agent-a", tool: "file.write" },
      },
      ...sequenceEvents("agent-b", SEQ, 0),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].sequence).toEqual(SEQ);
  });

  it("ignores non-tool events", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 0),
      {
        eventType: "agent.message",
        timestamp: "2026-11-29T10:03:00.000Z",
        payload: { agentId: "agent-a", tool: "db.query", message: "hello" },
      },
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].sequence).toEqual(SEQ);
  });

  it("filters clusters by agentId without changing counts", async () => {
    const other = ["shell.exec", "db.query"];
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 0),
      ...sequenceEvents("agent-c", other, 0),
      ...sequenceEvents("agent-d", other, 0),
    ]);
    const { clusters, counts } = await getCorrelations({ agentId: "agent-c" });
    expect(clusters).toHaveLength(1);
    expect(clusters[0].agentIds).toEqual(["agent-c", "agent-d"]);
    expect(counts.total).toBe(2);
  });

  it("returns the same cluster id on re-scan", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 0),
    ]);
    const first = await getCorrelations();
    const second = await getCorrelations();
    expect(second.clusters[0].id).toBe(first.clusters[0].id);
    expect(await findCorrelationCluster(first.clusters[0].id)).toBeDefined();
    expect(await findCorrelationCluster("cc-does-not-exist")).toBeUndefined();
  });
});

describe("window expiry", () => {
  it("drops events older than 5 minutes from the anchor, so the cluster disappears", async () => {
    // Agent A runs the sequence at 10:00–10:02; agent B runs it at
    // 10:06–10:08. The anchor is 10:08, the window starts at 10:03,
    // so A's events are out and no cluster forms.
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 6),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toEqual([]);
  });

  it("keeps a cluster when both agents run inside the same 5-minute window", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 2),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toHaveLength(1);
  });

  it("drops only the aged-out agent when a third agent joins late", async () => {
    // A at 10:00, B at 10:04, C at 10:06: anchor 10:08, window starts
    // 10:03, so A drops out but B and C still share the full sequence.
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 4),
      ...sequenceEvents("agent-c", SEQ, 6),
    ]);
    const { clusters } = await getCorrelations();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].agentIds).toEqual(["agent-b", "agent-c"]);
  });
});

describe("operator state", () => {
  it("attaches acknowledge and dismiss state on re-scan", async () => {
    await seed([
      ...sequenceEvents("agent-a", SEQ, 0),
      ...sequenceEvents("agent-b", SEQ, 0),
    ]);
    const { clusters } = await getCorrelations();
    const id = clusters[0].id;

    acknowledgeCluster(id, "reviewed — same runbook");
    const afterAck = await getCorrelations();
    expect(afterAck.clusters).toHaveLength(1);
    expect(afterAck.clusters[0].acknowledged).toBe(true);
    expect(afterAck.clusters[0].acknowledgeReason).toBe("reviewed — same runbook");
    expect(afterAck.clusters[0].acknowledgedAt).toBeDefined();
    expect(afterAck.clusters[0].id).toBe(id);
    expect(afterAck.counts).toEqual({
      total: 1,
      acknowledged: 1,
      dismissed: 0,
      active: 0,
      agentsInvolved: 2,
    });

    dismissCluster(id, "benign rollout");
    const afterDismiss = await getCorrelations();
    expect(afterDismiss.clusters[0].dismissed).toBe(true);
    expect(afterDismiss.clusters[0].dismissReason).toBe("benign rollout");
    expect(afterDismiss.counts.dismissed).toBe(1);
    expect(afterDismiss.counts.active).toBe(0);
  });
});
