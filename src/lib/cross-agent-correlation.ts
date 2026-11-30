import crypto from "crypto";

import { agentIdOfEvent, toolNameOfEvent } from "@/lib/baselines";
import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";

/**
 * Cross-agent correlation — deterministic, no LLM or model call anywhere
 * in this file. It scans the telemetry stream (src/lib/telemetry-stream.ts)
 * for two or more agents that ran the same ordered tool sequence inside
 * one window. A shared identical sequence across agents is the signal of
 * a coordinated attack: one agent running a sequence is ordinary work,
 * several agents running the same sequence at the same time is not.
 *
 * Fingerprint: the ordered sequence of tool names an agent called inside
 * the window, hashed with a real sha256 of the joined sequence. The hash
 * is computed, never invented — no hardcoded example value is used.
 *
 * Design decisions (fixed, documented here and in
 * src/app/correlations/README.md):
 *
 * 1. Window anchored at the latest tool-call event time in the stream
 *    (deterministic on the stored stream, NOT wall-clock — the same
 *    choice baselines.ts made for its recent window). The window is the
 *    5 minutes ending at that anchor. Events older than the window drop
 *    out, so a cluster disappears from the scan once its events age out.
 * 2. Minimum sequence length 2 tools. A single shared tool call is not
 *    a coordinated attack and would false-positive constantly — every
 *    agent calls web_search. A sequence of 2 or more identical tools in
 *    the same order is the minimum that means something.
 * 3. Cluster id is `cc-` + sha256 of fingerprint + earliest firstSeen in
 *    the cluster (first 32 hex chars). Re-scans produce the same id
 *    while the cluster is in the window, so an acknowledgement or
 *    dismissal recorded against an id stays attached to that cluster.
 *    The id changes if the cluster's earliest event ages out of the
 *    window, because the cluster is then a different set of events.
 * 4. Severity is fixed "high" for every cluster. Any multi-agent
 *    identical-sequence cluster is the threat; no score or probability
 *    is computed and none is invented.
 *
 * Order matters: the same tools in a different order produce a
 * different fingerprint and do not cluster. Only `tool.invocation` /
 * `tool.decision` events count, same as baselines.ts. Tool-name
 * extraction reuses baselines.ts (`toolNameOfEvent`: payload.tool as a
 * string or {name}, fallback payload.action) and agent extraction reuses
 * `agentIdOfEvent`, so the same payload shapes read the same way here.
 *
 * Operator state (acknowledged clusters, dismissed clusters) lives
 * in-memory on globalThis, like the prompt-injection dismissals and the
 * baseline acknowledgements, and is lost on restart.
 */

export const CORRELATION_WINDOW_MS = 5 * 60 * 1000;
export const MIN_SEQUENCE_LENGTH = 2;
export const MIN_CLUSTER_AGENTS = 2;

export type CorrelationSeverity = "high";

export type CrossAgentCluster = {
  id: string;
  /** sha256 hex of the joined tool sequence. */
  fingerprint: string;
  /** The shared ordered tool sequence. */
  sequence: string[];
  agentIds: string[];
  agentCount: number;
  firstSeen: string;
  lastSeen: string;
  severity: CorrelationSeverity;
  acknowledged: boolean;
  acknowledgedAt?: string;
  acknowledgeReason?: string;
  dismissed: boolean;
  dismissedAt?: string;
  dismissReason?: string;
};

export type CorrelationFilters = {
  agentId?: string;
};

export type CorrelationCounts = {
  total: number;
  acknowledged: number;
  dismissed: number;
  active: number;
  /** Agents appearing in at least one cluster. */
  agentsInvolved: number;
};

export type CorrelationScan = {
  clusters: CrossAgentCluster[];
  counts: CorrelationCounts;
};

// ---------------------------------------------------------------------------
// Fingerprint + cluster id
// ---------------------------------------------------------------------------

/** sha256 hex of the ordered tool sequence, joined with "\n". */
export function fingerprintFor(sequence: string[]): string {
  return crypto.createHash("sha256").update(sequence.join("\n")).digest("hex");
}

/**
 * Stable cluster id: `cc-` + sha256 of fingerprint + earliest firstSeen
 * in the cluster (first 32 hex chars).
 */
export function clusterIdFor(fingerprint: string, firstSeen: string): string {
  const hash = crypto
    .createHash("sha256")
    .update([fingerprint, firstSeen].join("\n"))
    .digest("hex");
  return `cc-${hash.slice(0, 32)}`;
}

// ---------------------------------------------------------------------------
// Operator state (in-memory, globalThis)
// ---------------------------------------------------------------------------

type OperatorRecord = { at: string; reason?: string };

const ACK_KEY = "__aagate_correlation_acknowledged";
const DISMISS_KEY = "__aagate_correlation_dismissed";

type CorrelationGlobal = {
  [ACK_KEY]?: Record<string, OperatorRecord>;
  [DISMISS_KEY]?: Record<string, OperatorRecord>;
};

function getAcknowledgements(): Record<string, OperatorRecord> {
  const store = (globalThis as CorrelationGlobal)[ACK_KEY];
  if (!store) {
    (globalThis as CorrelationGlobal)[ACK_KEY] = {};
    return (globalThis as CorrelationGlobal)[ACK_KEY] as Record<string, OperatorRecord>;
  }
  return store;
}

function getDismissals(): Record<string, OperatorRecord> {
  const store = (globalThis as CorrelationGlobal)[DISMISS_KEY];
  if (!store) {
    (globalThis as CorrelationGlobal)[DISMISS_KEY] = {};
    return (globalThis as CorrelationGlobal)[DISMISS_KEY] as Record<string, OperatorRecord>;
  }
  return store;
}

export function acknowledgeCluster(clusterId: string, reason?: string): OperatorRecord {
  const record: OperatorRecord = {
    at: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };
  getAcknowledgements()[clusterId] = record;
  return record;
}

export function dismissCluster(clusterId: string, reason?: string): OperatorRecord {
  const record: OperatorRecord = {
    at: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };
  getDismissals()[clusterId] = record;
  return record;
}

export function isClusterAcknowledged(clusterId: string): boolean {
  return clusterId in getAcknowledgements();
}

export function isClusterDismissed(clusterId: string): boolean {
  return clusterId in getDismissals();
}

export function resetCorrelationState(): void {
  (globalThis as CorrelationGlobal)[ACK_KEY] = {};
  (globalThis as CorrelationGlobal)[DISMISS_KEY] = {};
}

// ---------------------------------------------------------------------------
// Correlation scan: scan the live telemetry stream on read.
// ---------------------------------------------------------------------------

const TOOL_EVENT_TYPES = new Set(["tool.invocation", "tool.decision"]);

type ToolCall = {
  timestamp: string;
  timeMs: number;
  agentId: string;
  tool: string;
};

/**
 * Scan the current telemetry stream and return every cluster, with
 * acknowledgements and dismissals attached. The stream is the source of
 * truth and is scanned on every read, so a cluster appears as soon as
 * the second agent's matching sequence lands.
 */
export async function getCorrelations(
  filters: CorrelationFilters = {}
): Promise<CorrelationScan> {
  const events = await listTelemetry();

  // listTelemetry() returns newest-first; reverse to arrival order
  // before the stable sort, so events sharing one timestamp keep
  // their arrival order. Without this, same-millisecond events (a
  // batched OTLP export, or fast sequential calls) sort into reverse
  // arrival order and fingerprint the sequence backwards.
  const calls: ToolCall[] = events
    .slice()
    .reverse()
    .filter((event) => TOOL_EVENT_TYPES.has(event.eventType))
    .map((event) => ({
      timestamp: event.timestamp,
      timeMs: new Date(event.timestamp).getTime(),
      agentId: agentIdOfEvent(event),
      tool: toolNameOfEvent(event),
    }))
    .filter((call) => Number.isFinite(call.timeMs))
    .sort((a, b) => a.timeMs - b.timeMs || a.timestamp.localeCompare(b.timestamp));

  if (calls.length === 0) {
    return {
      clusters: [],
      counts: { total: 0, acknowledged: 0, dismissed: 0, active: 0, agentsInvolved: 0 },
    };
  }

  // Window anchored at the latest tool-call event time, not wall-clock.
  const anchorMs = calls[calls.length - 1].timeMs;
  const windowStartMs = anchorMs - CORRELATION_WINDOW_MS;
  const inWindow = calls.filter((call) => call.timeMs > windowStartMs);

  // Per-agent ordered tool sequence inside the window, with first/last seen.
  const perAgent = new Map<string, { sequence: string[]; firstSeen: string; lastSeen: string }>();
  for (const call of inWindow) {
    const entry = perAgent.get(call.agentId) ?? {
      sequence: [],
      firstSeen: call.timestamp,
      lastSeen: call.timestamp,
    };
    entry.sequence.push(call.tool);
    entry.lastSeen = call.timestamp;
    perAgent.set(call.agentId, entry);
  }

  // Group agents by fingerprint; only sequences of 2+ tools can cluster.
  const byFingerprint = new Map<string, { sequence: string[]; agents: string[]; firstSeen: string; lastSeen: string }>();
  for (const [agentId, entry] of perAgent) {
    if (entry.sequence.length < MIN_SEQUENCE_LENGTH) continue;
    const fingerprint = fingerprintFor(entry.sequence);
    const group = byFingerprint.get(fingerprint) ?? {
      sequence: entry.sequence,
      agents: [],
      firstSeen: entry.firstSeen,
      lastSeen: entry.lastSeen,
    };
    group.agents.push(agentId);
    if (entry.firstSeen < group.firstSeen) group.firstSeen = entry.firstSeen;
    if (entry.lastSeen > group.lastSeen) group.lastSeen = entry.lastSeen;
    byFingerprint.set(fingerprint, group);
  }

  const acknowledgements = getAcknowledgements();
  const dismissals = getDismissals();
  const allClusters: CrossAgentCluster[] = [];

  for (const [fingerprint, group] of byFingerprint) {
    if (group.agents.length < MIN_CLUSTER_AGENTS) continue;
    const agentIds = [...group.agents].sort();
    const id = clusterIdFor(fingerprint, group.firstSeen);
    const ack = acknowledgements[id];
    const dismissal = dismissals[id];
    allClusters.push({
      id,
      fingerprint,
      sequence: group.sequence,
      agentIds,
      agentCount: agentIds.length,
      firstSeen: group.firstSeen,
      lastSeen: group.lastSeen,
      severity: "high",
      acknowledged: ack !== undefined,
      ...(ack ? { acknowledgedAt: ack.at, acknowledgeReason: ack.reason } : {}),
      dismissed: dismissal !== undefined,
      ...(dismissal ? { dismissedAt: dismissal.at, dismissReason: dismissal.reason } : {}),
    });
  }

  allClusters.sort(
    (a, b) => new Date(a.firstSeen).getTime() - new Date(b.firstSeen).getTime()
  );

  const counts: CorrelationCounts = {
    total: allClusters.length,
    acknowledged: allClusters.filter((c) => c.acknowledged).length,
    dismissed: allClusters.filter((c) => c.dismissed).length,
    active: allClusters.filter((c) => !c.acknowledged && !c.dismissed).length,
    agentsInvolved: new Set(allClusters.flatMap((c) => c.agentIds)).size,
  };

  const clusters = filters.agentId
    ? allClusters.filter((c) => c.agentIds.includes(filters.agentId as string))
    : allClusters;

  return { clusters, counts };
}

/** Find one cluster by id, or undefined when it is not in the scan. */
export async function findCorrelationCluster(
  clusterId: string
): Promise<CrossAgentCluster | undefined> {
  const { clusters } = await getCorrelations();
  return clusters.find((cluster) => cluster.id === clusterId);
}
