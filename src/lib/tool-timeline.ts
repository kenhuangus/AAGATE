/**
 * Per-agent tool-call timeline, read from real telemetry.
 *
 * Sources: `tool.invocation` events (posted by the SDK and by the tool
 * gateway, which records its allow/deny decision plus policy ids in the
 * payload) and `tool.decision` events (same shape, if a gateway ever posts
 * them separately). AIVSS score is shown ONLY when the event actually
 * carries one; otherwise the score is null and the UI shows "—".
 * Nothing here invents a score.
 */

import type { TelemetryEvent } from "@/lib/telemetry-stream";
import { filterTelemetryForAgent } from "@/lib/telemetry-scoring";

export type ToolCallEntry = {
  timestamp: string;
  eventType: string;
  tool: string;
  target: string;
  decision: "allow" | "deny" | "unknown";
  policyIds: string[];
  result?: string;
  /** AIVSS score only when the telemetry event carries one, else null. */
  aivssScore: number | null;
  message?: string;
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function toolName(payload: Record<string, unknown>): string {
  if (typeof payload.tool === "string") return payload.tool;
  const tool = asRecord(payload.tool);
  if (typeof tool.name === "string") return tool.name;
  if (typeof payload.action === "string") return payload.action;
  return "unknown";
}

function toolTarget(payload: Record<string, unknown>): string {
  if (typeof payload.target === "string") return payload.target;
  const tool = asRecord(payload.tool);
  if (typeof tool.target === "string") return tool.target;
  if (typeof payload.targetUrl === "string") return payload.targetUrl;
  return "—";
}

function decisionOf(payload: Record<string, unknown>): "allow" | "deny" | "unknown" {
  if (payload.decision === "allow" || payload.decision === "deny") return payload.decision;
  const policy = asRecord(payload.policy);
  if (policy.decision === "allow" || policy.decision === "deny") return policy.decision;
  return "unknown";
}

function policyIdsOf(payload: Record<string, unknown>): string[] {
  const policy = asRecord(payload.policy);
  const ids = policy.policyIds ?? payload.policyIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

function aivssScoreOf(payload: Record<string, unknown>): number | null {
  const candidates = [payload.aivssScore, payload.aivss, asRecord(payload.score).aivss];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
  }
  return null;
}

export function buildToolTimeline(events: TelemetryEvent[], agentId: string): ToolCallEntry[] {
  return filterTelemetryForAgent(events, agentId)
    .filter((event) => event.eventType === "tool.invocation" || event.eventType === "tool.decision")
    .map((event) => {
      const payload = event.payload as Record<string, unknown>;
      return {
        timestamp: event.timestamp,
        eventType: event.eventType,
        tool: toolName(payload),
        target: toolTarget(payload),
        decision: decisionOf(payload),
        policyIds: policyIdsOf(payload),
        ...(typeof payload.result === "string" ? { result: payload.result } : {}),
        aivssScore: aivssScoreOf(payload),
        ...(typeof payload.message === "string" ? { message: payload.message } : {}),
      };
    })
    .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}
