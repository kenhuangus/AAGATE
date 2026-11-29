import crypto from "crypto";

import { listTelemetry, type TelemetryEvent } from "@/lib/telemetry-stream";

/**
 * Agent behavior baseline profiler — deterministic, learned per-agent
 * baselines from the telemetry stream. No LLM or model call anywhere in
 * this file, and no z-scores, p-values, or calibrated probabilities:
 * the free-model proposal in
 * ~/workspace/aagate-openrouter-10-improvements-2026-11-28.md item #5
 * (rolling z-scores, >3σ, "p-value < 0.001") was rejected because the
 * telemetry events carry no latency, token, or error-rate fields to
 * score that way. What is learned here is counts, sets, and rates over
 * tool-call events only.
 *
 * This is NOT the `baselineScore` in src/lib/telemetry-analysis.ts.
 * That score is a weighted event-count heuristic capped at 100; it is
 * not a learned baseline and nothing here reuses or contradicts it.
 *
 * Baseline window: an agent's FIRST 20 tool-call events
 * (`tool.invocation` / `tool.decision`). 20 is the minimum sample;
 * below it the agent is still learning and produces no drift flags.
 * The baseline records the tool set, per-tool call counts and per-hour
 * rate over the baseline window, the set of target patterns seen per
 * tool, and the set of UTC hours with baseline activity. Everything
 * after the baseline window is evaluated for drift.
 *
 * Per-hour rate: per-tool count divided by the baseline window span in
 * hours, with a 1-hour floor. A baseline that spans 30 minutes counts
 * its calls against 1 hour, so a short, dense baseline does not
 * produce an inflated per-hour rate.
 *
 * Target pattern (narrow, exact): the variable parts of a target are
 * stripped before comparison, so a known tool called with a new but
 * similar target does NOT flag.
 *   - URL targets (`http://` / `https://`): the pattern is the scheme
 *     plus the lowercased host only. Path, query, and port are dropped,
 *     so `https://api.example.com/v1/users/123` and
 *     `https://api.example.com/v2/orders/9` share the pattern
 *     `https://api.example.com`.
 *   - Other targets: UUIDs are replaced with `*`, runs of 8 or more
 *     hex characters are replaced with `*`, and standalone numbers are
 *     replaced with `*`. `/data/users/123/profile` and
 *     `/data/users/456/profile` share one pattern, with the id segment
 *     replaced by a star.
 *   - A target that is a JSON object string: the `url`, `target`,
 *     `path`, or `file` field is used when present (first one found, in
 *     that order); otherwise the raw string is normalized as above.
 * A new-target flag fires only when the normalized pattern matches NO
 * previously seen pattern for that tool.
 *
 * Drift kinds:
 *   - new-tool: a tool not in the baseline set. Severity high.
 *   - frequency-spike: per-tool rate in the recent 1-hour window is
 *     more than 3x its baseline per-hour rate AND at least 5 calls in
 *     that recent hour. Both conditions are required. Severity medium.
 *     The recent window is anchored at the agent's latest post-baseline
 *     event, so the check is deterministic on the stored stream and
 *     does not depend on wall-clock time.
 *   - new-target: a target whose pattern matches no baseline pattern
 *     for that (known) tool. Severity medium.
 *   - out-of-hours: activity in a UTC hour with zero baseline events.
 *     Severity low. Only active when the baseline covers at least 4
 *     distinct UTC hours; below that the guard suppresses the flag,
 *     because a baseline drawn from 1–3 hours says nothing about the
 *     agent's usual hours.
 *
 * Drift is de-duplicated: one flag per (agent, kind, tool, detail key)
 * — the first offending event for a new tool, target pattern, or hour,
 * and one spike flag per tool. Each flag id is the sha256 of timestamp
 * + agentId + drift kind + tool + detail, so a re-scan produces the
 * same id.
 *
 * Operator state (acknowledged flags, accepted drift signatures) lives
 * in-memory on globalThis, like the prompt-injection dismissals, and is
 * lost on restart. "Accept as new normal" is an explicit operator
 * action only, never automatic: the accepted signature (agentId + kind
 * + tool + detail key) is folded into evaluation, so the same drift
 * re-scanned no longer flags.
 */

export const BASELINE_MIN_EVENTS = 20;
export const SPIKE_MULTIPLIER = 3;
export const SPIKE_MIN_CALLS = 5;
export const OUT_OF_HOURS_MIN_DISTINCT_HOURS = 4;
export const RECENT_WINDOW_MS = 60 * 60 * 1000;

export type DriftKind = "new-tool" | "frequency-spike" | "new-target" | "out-of-hours";

export type DriftSeverity = "high" | "medium" | "low";

export const DRIFT_KINDS: DriftKind[] = ["new-tool", "frequency-spike", "new-target", "out-of-hours"];
export const DRIFT_SEVERITIES: DriftSeverity[] = ["high", "medium", "low"];

const DRIFT_SEVERITY: Record<DriftKind, DriftSeverity> = {
  "new-tool": "high",
  "frequency-spike": "medium",
  "new-target": "medium",
  "out-of-hours": "low",
};

const DRIFT_LABEL: Record<DriftKind, string> = {
  "new-tool": "New tool",
  "frequency-spike": "Frequency spike",
  "new-target": "New target",
  "out-of-hours": "Out-of-hours activity",
};

export type BaselineTool = {
  tool: string;
  count: number;
  /** Per-hour rate over the baseline window (1-hour floor on the span). */
  perHourRate: number;
  /** Normalized target patterns seen for this tool in the baseline. */
  targetPatterns: string[];
};

export type AgentBaseline = {
  agentId: string;
  /** "learning" below 20 tool-call events, "active" at 20 or more. */
  state: "learning" | "active";
  /** Total tool-call events seen for the agent. */
  eventCount: number;
  /** Events in the baseline window (min(eventCount, 20)). */
  baselineEventCount: number;
  /** Events after the baseline window. */
  postBaselineEventCount: number;
  baselineWindowStart: string | null;
  baselineWindowEnd: string | null;
  /** Baseline window span in hours, with the 1-hour floor applied. */
  baselineWindowHours: number;
  tools: BaselineTool[];
  /** UTC hours (0–23) with baseline activity, sorted. */
  usualHours: number[];
};

export type BaselineDriftFlag = {
  id: string;
  agentId: string;
  kind: DriftKind;
  kindLabel: string;
  severity: DriftSeverity;
  tool: string;
  /** Human-readable description of what changed vs the baseline. */
  detail: string;
  /** Stable key the "accept as new normal" action matches on. */
  signature: string;
  timestamp: string;
  acknowledged: boolean;
  acknowledgedAt?: string;
  acknowledgeReason?: string;
};

export type BaselineFilters = {
  agentId?: string;
  severity?: DriftSeverity;
  kind?: DriftKind;
};

export type BaselineCounts = {
  total: number;
  acknowledged: number;
  active: number;
  bySeverity: Record<DriftSeverity, number>;
  byKind: Record<DriftKind, number>;
};

export type BaselineScan = {
  baselines: AgentBaseline[];
  flags: BaselineDriftFlag[];
  counts: BaselineCounts;
};

// ---------------------------------------------------------------------------
// Event shaping
// ---------------------------------------------------------------------------

const TOOL_EVENT_TYPES = new Set(["tool.invocation", "tool.decision"]);

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function agentIdOfEvent(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.agentId === "string" && payload.agentId.trim() !== "") {
    return payload.agentId;
  }
  const agent = asRecord(payload.agent);
  if (typeof agent.id === "string" && agent.id.trim() !== "") return agent.id;
  return "unknown";
}

/**
 * Tool name: payload.tool may be a string or {name}; payload.action may
 * carry the tool name (see getToolName in telemetry-analysis.ts).
 */
export function toolNameOfEvent(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.tool === "string" && payload.tool.trim() !== "") return payload.tool;
  const tool = asRecord(payload.tool);
  if (typeof tool.name === "string" && tool.name.trim() !== "") return tool.name;
  if (typeof payload.action === "string" && payload.action.trim() !== "") return payload.action;
  return "unknown";
}

/** Raw target string, or "" when the event carries no target. */
export function targetOfEvent(event: TelemetryEvent): string {
  const payload = event.payload as Record<string, unknown>;
  if (typeof payload.target === "string") return payload.target;
  const tool = asRecord(payload.tool);
  if (typeof tool.target === "string") return tool.target;
  if (typeof payload.targetUrl === "string") return payload.targetUrl;
  return "";
}

const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const LONG_HEX_RE = /\b[0-9a-fA-F]{8,}\b/g;
const NUMBER_RE = /\b\d+\b/g;

/** Normalize a target into its pattern: variable segments stripped. */
export function targetPatternOf(rawTarget: string): string {
  const target = rawTarget.trim();
  if (target === "") return "";
  // JSON-object target: prefer a url/target/path/file field.
  if (target.startsWith("{")) {
    try {
      const parsed = JSON.parse(target) as unknown;
      const record = asRecord(parsed);
      for (const field of ["url", "target", "path", "file"]) {
        if (typeof record[field] === "string" && (record[field] as string).trim() !== "") {
          return targetPatternOf(record[field] as string);
        }
      }
    } catch {
      // Not valid JSON; fall through to raw normalization.
    }
  }
  const urlMatch = /^(https?):\/\/([^/:?#]+)/i.exec(target);
  if (urlMatch) {
    return `${urlMatch[1].toLowerCase()}://${urlMatch[2].toLowerCase()}`;
  }
  return target
    .replace(UUID_RE, "*")
    .replace(LONG_HEX_RE, "*")
    .replace(NUMBER_RE, "*");
}

function utcHourOf(timestamp: string): number {
  return new Date(timestamp).getUTCHours();
}

type ToolCall = {
  timestamp: string;
  timeMs: number;
  tool: string;
  target: string;
  pattern: string;
  hour: number;
};

function toolCallsOf(events: TelemetryEvent[], agentId: string): ToolCall[] {
  return events
    .filter((event) => TOOL_EVENT_TYPES.has(event.eventType) && agentIdOfEvent(event) === agentId)
    .map((event) => {
      const target = targetOfEvent(event);
      return {
        timestamp: event.timestamp,
        timeMs: new Date(event.timestamp).getTime(),
        tool: toolNameOfEvent(event),
        target,
        pattern: targetPatternOf(target),
        hour: utcHourOf(event.timestamp),
      };
    })
    .filter((call) => Number.isFinite(call.timeMs))
    .sort((a, b) => a.timeMs - b.timeMs || a.timestamp.localeCompare(b.timestamp));
}

// ---------------------------------------------------------------------------
// Operator state (in-memory, globalThis)
// ---------------------------------------------------------------------------

type Acknowledgement = { acknowledgedAt: string; reason?: string };

const ACK_KEY = "__aagate_baseline_acknowledged";
const ACCEPTED_KEY = "__aagate_baseline_accepted";

type BaselineGlobal = {
  [ACK_KEY]?: Record<string, Acknowledgement>;
  [ACCEPTED_KEY]?: Record<string, true>;
};

function getAcknowledgements(): Record<string, Acknowledgement> {
  const store = (globalThis as BaselineGlobal)[ACK_KEY];
  if (!store) {
    (globalThis as BaselineGlobal)[ACK_KEY] = {};
    return (globalThis as BaselineGlobal)[ACK_KEY] as Record<string, Acknowledgement>;
  }
  return store;
}

function getAccepted(): Record<string, true> {
  const store = (globalThis as BaselineGlobal)[ACCEPTED_KEY];
  if (!store) {
    (globalThis as BaselineGlobal)[ACCEPTED_KEY] = {};
    return (globalThis as BaselineGlobal)[ACCEPTED_KEY] as Record<string, true>;
  }
  return store;
}

export function acknowledgeFlag(flagId: string, reason?: string): Acknowledgement {
  const record: Acknowledgement = {
    acknowledgedAt: new Date().toISOString(),
    ...(reason ? { reason } : {}),
  };
  getAcknowledgements()[flagId] = record;
  return record;
}

export function isFlagAcknowledged(flagId: string): boolean {
  return flagId in getAcknowledgements();
}

/** Record an accepted drift signature. Returns the stored signature. */
export function acceptFlagSignature(signature: string): string {
  getAccepted()[signature] = true;
  return signature;
}

export function isSignatureAccepted(signature: string): boolean {
  return signature in getAccepted();
}

export function listAcceptedSignatures(): string[] {
  return Object.keys(getAccepted());
}

export function resetBaselineState(): void {
  (globalThis as BaselineGlobal)[ACK_KEY] = {};
  (globalThis as BaselineGlobal)[ACCEPTED_KEY] = {};
}

// ---------------------------------------------------------------------------
// Baseline learning + drift detection
// ---------------------------------------------------------------------------

function signatureFor(agentId: string, kind: DriftKind, tool: string, key: string): string {
  return [agentId, kind, tool, key].join("\n");
}

/** Stable flag id: sha256 of timestamp + agentId + drift kind + tool + detail. */
export function driftFlagIdFor(
  timestamp: string,
  agentId: string,
  kind: DriftKind,
  tool: string,
  detail: string
): string {
  const hash = crypto
    .createHash("sha256")
    .update([timestamp, agentId, kind, tool, detail].join("\n"))
    .digest("hex");
  return `bd-${hash.slice(0, 32)}`;
}

function buildBaseline(agentId: string, calls: ToolCall[]): AgentBaseline {
  const baselineCalls = calls.slice(0, BASELINE_MIN_EVENTS);
  const startMs = baselineCalls.length > 0 ? baselineCalls[0].timeMs : 0;
  const endMs = baselineCalls.length > 0 ? baselineCalls[baselineCalls.length - 1].timeMs : 0;
  const spanHours = Math.max((endMs - startMs) / 3_600_000, 1);

  const perTool = new Map<string, { count: number; patterns: Set<string> }>();
  const hours = new Set<number>();
  for (const call of baselineCalls) {
    hours.add(call.hour);
    const entry = perTool.get(call.tool) ?? { count: 0, patterns: new Set<string>() };
    entry.count += 1;
    if (call.pattern !== "") entry.patterns.add(call.pattern);
    perTool.set(call.tool, entry);
  }

  const tools: BaselineTool[] = Array.from(perTool.entries())
    .map(([tool, entry]) => ({
      tool,
      count: entry.count,
      perHourRate: entry.count / spanHours,
      targetPatterns: Array.from(entry.patterns).sort(),
    }))
    .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));

  return {
    agentId,
    state: calls.length >= BASELINE_MIN_EVENTS ? "active" : "learning",
    eventCount: calls.length,
    baselineEventCount: baselineCalls.length,
    postBaselineEventCount: Math.max(calls.length - BASELINE_MIN_EVENTS, 0),
    baselineWindowStart: baselineCalls.length > 0 ? baselineCalls[0].timestamp : null,
    baselineWindowEnd: baselineCalls.length > 0 ? baselineCalls[baselineCalls.length - 1].timestamp : null,
    baselineWindowHours: spanHours,
    tools,
    usualHours: Array.from(hours).sort((a, b) => a - b),
  };
}

function detectDrift(agentId: string, baseline: AgentBaseline, calls: ToolCall[]): BaselineDriftFlag[] {
  if (baseline.state !== "active") return [];
  const post = calls.slice(BASELINE_MIN_EVENTS);
  if (post.length === 0) return [];

  const accepted = getAccepted();
  const acknowledgements = getAcknowledgements();
  const baselineTools = new Map(baseline.tools.map((t) => [t.tool, t]));
  const flags: BaselineDriftFlag[] = [];
  const seen = new Set<string>();

  const push = (kind: DriftKind, tool: string, key: string, detail: string, timestamp: string) => {
    const signature = signatureFor(agentId, kind, tool, key);
    if (signature in accepted) return;
    if (seen.has(signature)) return;
    seen.add(signature);
    const id = driftFlagIdFor(timestamp, agentId, kind, tool, detail);
    const ack = acknowledgements[id];
    flags.push({
      id,
      agentId,
      kind,
      kindLabel: DRIFT_LABEL[kind],
      severity: DRIFT_SEVERITY[kind],
      tool,
      detail,
      signature,
      timestamp,
      acknowledged: ack !== undefined,
      ...(ack ? { acknowledgedAt: ack.acknowledgedAt, acknowledgeReason: ack.reason } : {}),
    });
  };

  // new-tool and new-target: first offending post-baseline event per key.
  for (const call of post) {
    const known = baselineTools.get(call.tool);
    if (!known) {
      push("new-tool", call.tool, call.tool, `Tool ${call.tool} was not used in the baseline window.`, call.timestamp);
      continue;
    }
    if (call.pattern !== "" && !known.targetPatterns.includes(call.pattern)) {
      push(
        "new-target",
        call.tool,
        call.pattern,
        `Tool ${call.tool} was called with a target matching no baseline pattern for that tool: ${call.target || call.pattern} (pattern ${call.pattern}).`,
        call.timestamp
      );
    }
  }

  // frequency-spike: per-tool rate in the recent 1h window, anchored at
  // the latest post-baseline event. Both conditions required: >3x the
  // baseline per-hour rate AND at least 5 calls in that recent hour.
  const anchorMs = post[post.length - 1].timeMs;
  const recentStart = anchorMs - RECENT_WINDOW_MS;
  const recentCounts = new Map<string, number>();
  for (const call of post) {
    if (call.timeMs > recentStart) {
      recentCounts.set(call.tool, (recentCounts.get(call.tool) ?? 0) + 1);
    }
  }
  for (const [tool, recentCount] of recentCounts) {
    const known = baselineTools.get(tool);
    if (!known) continue; // New tools are flagged as new-tool, not as spikes.
    if (recentCount >= SPIKE_MIN_CALLS && recentCount > SPIKE_MULTIPLIER * known.perHourRate) {
      push(
        "frequency-spike",
        tool,
        tool,
        `Tool ${tool} was called ${recentCount} times in the last hour, vs a baseline rate of ${formatRate(known.perHourRate)} calls/hour (spike rule: more than 3x baseline and at least 5 calls).`,
        post[post.length - 1].timestamp
      );
    }
  }

  // out-of-hours: one flag per (tool, UTC hour), only when the baseline
  // covers at least 4 distinct hours.
  if (baseline.usualHours.length >= OUT_OF_HOURS_MIN_DISTINCT_HOURS) {
    const usual = new Set(baseline.usualHours);
    for (const call of post) {
      if (!usual.has(call.hour)) {
        push(
          "out-of-hours",
          call.tool,
          `hour:${call.hour}`,
          `Tool ${call.tool} ran at UTC hour ${call.hour}, an hour with no baseline activity. Baseline hours: ${baseline.usualHours.join(", ")}.`,
          call.timestamp
        );
      }
    }
  }

  return flags.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

function formatRate(rate: number): string {
  return Number.isInteger(rate) ? String(rate) : rate.toFixed(2);
}

/**
 * Learn a baseline per agent from the current telemetry stream and
 * evaluate everything after each baseline window for drift. Agents
 * below 20 tool-call events are reported as learning and produce no
 * drift flags.
 */
export async function getBaselines(filters: BaselineFilters = {}): Promise<BaselineScan> {
  const events = await listTelemetry();
  const agentIds = Array.from(new Set(events.map(agentIdOfEvent))).sort();
  const baselines: AgentBaseline[] = [];
  const allFlags: BaselineDriftFlag[] = [];

  for (const agentId of agentIds) {
    const calls = toolCallsOf(events, agentId);
    if (calls.length === 0) continue;
    const baseline = buildBaseline(agentId, calls);
    baselines.push(baseline);
    allFlags.push(...detectDrift(agentId, baseline, calls));
  }

  const counts: BaselineCounts = {
    total: allFlags.length,
    acknowledged: allFlags.filter((f) => f.acknowledged).length,
    active: allFlags.filter((f) => !f.acknowledged).length,
    bySeverity: {
      high: allFlags.filter((f) => f.severity === "high").length,
      medium: allFlags.filter((f) => f.severity === "medium").length,
      low: allFlags.filter((f) => f.severity === "low").length,
    },
    byKind: {
      "new-tool": allFlags.filter((f) => f.kind === "new-tool").length,
      "frequency-spike": allFlags.filter((f) => f.kind === "frequency-spike").length,
      "new-target": allFlags.filter((f) => f.kind === "new-target").length,
      "out-of-hours": allFlags.filter((f) => f.kind === "out-of-hours").length,
    },
  };

  const flags = allFlags.filter((flag) => {
    if (filters.agentId && flag.agentId !== filters.agentId) return false;
    if (filters.severity && flag.severity !== filters.severity) return false;
    if (filters.kind && flag.kind !== filters.kind) return false;
    return true;
  });

  // The agent filter narrows the baseline table too; severity/kind
  // filters apply to flags only. Counts are always unfiltered.
  const shownBaselines = filters.agentId
    ? baselines.filter((b) => b.agentId === filters.agentId)
    : baselines;

  return { baselines: shownBaselines, flags, counts };
}

/** Find one drift flag by id, or undefined when it is not in the scan. */
export async function findBaselineFlag(flagId: string): Promise<BaselineDriftFlag | undefined> {
  const { flags } = await getBaselines();
  return flags.find((flag) => flag.id === flagId);
}

/** Learn the baseline for a single agent without evaluating drift. */
export async function getAgentBaseline(agentId: string): Promise<AgentBaseline | undefined> {
  const events = await listTelemetry();
  const calls = toolCallsOf(events, agentId);
  if (calls.length === 0) return undefined;
  return buildBaseline(agentId, calls);
}
