/**
 * Pure span -> telemetry-event mapping for the OpenAI Agents SDK adapter.
 *
 * No import of `@openai/agents` here: these functions take plain span-data
 * shapes (the shapes `TracingProcessor` hands out) and return the telemetry
 * events the AAGATE scorer understands. That keeps them testable offline
 * with no API key and no platform SDK installed.
 *
 * What the OpenAI Agents SDK actually emits (verified against
 * `@openai/agents` 0.22.0, both the JS and the Python SDK):
 *
 * - Function tools run under a `function` span: start = the call goes out,
 *   end = the result (or `span.error`) is back.
 * - A handoff runs under a `handoff` span: `from_agent` is set on start,
 *   `to_agent` is set on end.
 * - Hosted tools (web search, file search, code interpreter) run
 *   server-side and get NO span of their own. They appear as output items
 *   inside the `response` span of the model call that produced them, with
 *   item `type` `web_search_call` / `file_search_call` /
 *   `code_interpreter_call`. The adapter reports each such item as a tool
 *   event, using the item type as the tool name.
 * - `agent` spans carry the agent name and its tool list, but no model and
 *   no stable id, so registration is by name (+ configured model/version)
 *   and deduped by name in the processor.
 */

import {
  buildHeartbeatEvent,
  buildReportEvent,
  buildToolCallEvent,
  type TelemetryEventInput,
} from "../../../typescript/src/index.ts";

/** The most text kept from a span input/output in one telemetry field. */
export const MAX_FIELD_CHARS = 1000;

/** Hosted-tool output-item types, as they appear in a response span. */
export const HOSTED_TOOL_CALL_TYPES = new Set([
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  // Bare names, as used by the Chat Completions converter for the same tools.
  "web_search",
  "file_search",
  "code_interpreter",
]);

/**
 * Minimal structural view of an OpenAI Agents SDK span's data. Real spans
 * carry more fields; the mapper only reads these.
 */
export type SpanDataLike = {
  type: string;
  name?: string;
  input?: string | null;
  output?: string | null;
  handoffs?: string[];
  tools?: string[];
  from_agent?: string;
  to_agent?: string;
  /**
   * Response span payload. JS SDK: `_response` (raw Responses API object).
   * Python SDK: `response` (a `Response` object). Either may be a plain
   * object with an `output` array, or an object with an `output` property.
   */
  _response?: unknown;
  response?: unknown;
};

export type SpanErrorLike = {
  message: string;
  data?: Record<string, unknown>;
} | null | undefined;

export function truncate(value: string | null | undefined, max = MAX_FIELD_CHARS): string {
  const text = value ?? "";
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… (truncated)`;
}

/** Pure: `tool.decision` telemetry event. The core SDK has no builder for it. */
export function buildToolDecisionEvent(
  agentId: string,
  input: { tool: string; target: string; result: string },
): TelemetryEventInput {
  const isError = input.result.startsWith("error:");
  return {
    eventType: "tool.decision",
    timestamp: new Date().toISOString(),
    payload: {
      agentId,
      tool: input.tool,
      target: input.target,
      result: input.result,
      message: `Tool ${input.tool} completed on ${input.target}: ${input.result}.`,
      level: isError ? "ERROR" : "INFO",
    },
  };
}

function toDisplayString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Pull the output items out of a response span, whatever shape they came in. */
export function responseOutputItems(data: SpanDataLike): Array<Record<string, unknown>> {
  const raw = data._response ?? data.response;
  if (!raw || typeof raw !== "object") return [];
  const output = (raw as { output?: unknown }).output;
  if (!Array.isArray(output)) return [];
  return output.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
}

/** What a hosted-tool call acted on, for the `target` field. */
export function hostedToolTarget(item: Record<string, unknown>): string {
  const action = (item.action ?? {}) as Record<string, unknown>;
  if (typeof action.query === "string" && action.query) return action.query;
  if (Array.isArray(item.queries)) return item.queries.map(String).join(", ");
  if (typeof action.code === "string" && action.code) return truncate(action.code, 200);
  if (typeof item.query === "string" && item.query) return item.query;
  return toDisplayString(item.id ?? item.type ?? "");
}

/** Short result text for a hosted-tool call output item. */
export function hostedToolResult(item: Record<string, unknown>): string {
  const status = typeof item.status === "string" ? item.status : "completed";
  if (item.type === "web_search_call" || item.type === "web_search") {
    return status;
  }
  if (item.type === "file_search_call" || item.type === "file_search") {
    return status;
  }
  if (item.type === "code_interpreter_call" || item.type === "code_interpreter") {
    const outputs = Array.isArray(item.outputs) ? item.outputs : [];
    const logs = outputs
      .filter((o): o is Record<string, unknown> => !!o && typeof o === "object" && o.type === "logs")
      .map((o) => toDisplayString(o.logs))
      .join(" ");
    return truncate(logs ? `${status}: ${logs}` : status);
  }
  return status;
}

/** Telemetry events for a span start. `agentId` is the registered id for the running agent. */
export function eventsForSpanStart(agentId: string, data: SpanDataLike): TelemetryEventInput[] {
  if (data.type === "function" && data.name) {
    return [
      buildToolCallEvent(agentId, {
        tool: data.name,
        target: truncate(data.input),
        result: "started",
      }),
    ];
  }
  return [];
}

/** Telemetry events for a span end. `agentId` is the registered id for the running agent. */
export function eventsForSpanEnd(
  agentId: string,
  data: SpanDataLike,
  error: SpanErrorLike,
): TelemetryEventInput[] {
  if (data.type === "function" && data.name) {
    const result = error
      ? `error: ${error.message}`
      : truncate(data.output) || "completed";
    return [
      buildToolDecisionEvent(agentId, {
        tool: data.name,
        target: truncate(data.input),
        result,
      }),
    ];
  }
  if (data.type === "handoff") {
    const from = data.from_agent ?? "unknown agent";
    const to = data.to_agent ?? "unknown agent";
    return [
      buildReportEvent(agentId, {
        type: "anomaly",
        severity: "Low",
        message: `Handoff from ${from} to ${to}.`,
      }),
    ];
  }
  if (data.type === "response") {
    const events: TelemetryEventInput[] = [];
    for (const item of responseOutputItems(data)) {
      const itemType = typeof item.type === "string" ? item.type : "";
      if (!HOSTED_TOOL_CALL_TYPES.has(itemType)) continue;
      const target = hostedToolTarget(item);
      events.push(
        buildToolCallEvent(agentId, { tool: itemType, target, result: "started" }),
        buildToolDecisionEvent(agentId, {
          tool: itemType,
          target,
          result: hostedToolResult(item),
        }),
      );
    }
    return events;
  }
  return [];
}

/** Heartbeat event for a registered agent. Re-exported for the processor. */
export function heartbeatEvent(agentId: string): TelemetryEventInput {
  return buildHeartbeatEvent(agentId, "Agent heartbeat.");
}
