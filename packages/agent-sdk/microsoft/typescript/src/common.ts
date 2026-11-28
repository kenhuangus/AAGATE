/**
 * Shared helpers for the AAGATE Microsoft adapter (TypeScript).
 *
 * Mirrors the Python `_common.py` and the GCP adapter's pure mapping
 * functions: a `tool.decision` event builder with the same payload
 * shape as `tool.invocation` (`tool` mirrored in `action` so the
 * scorer's getToolName finds it), a target derivation, and a result
 * summarizer.
 */

export type ToolDecisionInput = {
  functionCallId: string;
  tool: string;
  target: string;
  /** "ok" on success, "error: <detail>" on failure. */
  result: string;
  success: boolean;
  error?: string;
  durationMs?: number;
  extra?: Record<string, unknown>;
};

export type TelemetryEventInput = {
  eventType: string;
  timestamp: string;
  payload: Record<string, unknown>;
};

/** Pure: a `tool.decision` telemetry event, same shape as `tool.invocation`. */
export function buildToolDecisionEvent(
  agentId: string,
  input: ToolDecisionInput,
): TelemetryEventInput {
  const message = input.success
    ? `Tool ${input.tool} finished: ${input.result}.`
    : `Tool ${input.tool} failed: ${input.error ?? input.result}.`;
  return {
    eventType: "tool.decision",
    timestamp: new Date().toISOString(),
    payload: {
      agentId,
      tool: input.tool,
      // `action` mirrors `tool` so the scorer's getToolName finds it.
      action: input.tool,
      target: input.target,
      result: input.result,
      success: input.success,
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      function_call_id: input.functionCallId,
      // The call ran (it was not denied by policy); a failure is a tool
      // error, not a policy denial.
      decision: "allow",
      message,
      level: input.success ? "INFO" : "ERROR",
      ...(input.extra ?? {}),
    },
  };
}

/** Pure: a `tool.invocation` event carrying the join key, so the decision can be matched to it. */
export function buildToolInvocationEvent(
  agentId: string,
  tool: string,
  target: string,
  functionCallId: string,
): TelemetryEventInput {
  return {
    eventType: "tool.invocation",
    timestamp: new Date().toISOString(),
    payload: {
      agentId,
      tool,
      target,
      result: "started",
      message: `Tool ${tool} called on ${target}: started.`,
      level: "INFO",
      function_call_id: functionCallId,
    },
  };
}

const TARGET_FIELDS = [
  "file_path",
  "path",
  "filePath",
  "command",
  "url",
  "target",
  "pattern",
  "query",
  "city",
  "location",
] as const;

/** Pure: a short human-readable target for a tool call, from its args. */
export function describeToolTarget(tool: string, args: unknown): string {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const field of TARGET_FIELDS) {
      const value = record[field];
      if (typeof value === "string" && value.trim() !== "") {
        return value.length > 200 ? `${value.slice(0, 200)}…` : value;
      }
    }
  }
  if (args === undefined || args === null) return tool;
  try {
    const json = JSON.stringify(args);
    if (json && json !== "{}") {
      return json.length > 120 ? `${json.slice(0, 120)}…` : json;
    }
  } catch {
    // Fall through to the tool name.
  }
  return tool;
}

/** Short result string for a `tool.decision` event. */
export function summarizeResult(response: unknown): string {
  if (response === undefined || response === null) return "ok";
  if (typeof response === "string") {
    return response === "" ? "ok" : response.length > 200 ? `${response.slice(0, 200)}…` : response;
  }
  if (
    typeof response === "object" &&
    !Array.isArray(response) &&
    Object.keys(response as Record<string, unknown>).length === 0
  ) {
    return "ok";
  }
  try {
    const json = JSON.stringify(response);
    if (!json) return "ok";
    return json.length > 200 ? `${json.slice(0, 200)}…` : json;
  } catch {
    const text = String(response);
    return text ? (text.length > 200 ? `${text.slice(0, 200)}…` : text) : "ok";
  }
}
