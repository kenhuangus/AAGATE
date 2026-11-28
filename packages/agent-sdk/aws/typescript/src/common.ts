/**
 * Shared helpers for the AAGATE AWS adapter (TypeScript).
 *
 * The Bedrock tracer (`bedrock.ts`) and the Strands hooks
 * (`strands.ts`) build the same telemetry event shapes as the GCP
 * adapter, and both send through the same promise-chain queue:
 * registration is enqueued first, so by the time an event task runs
 * the agent id is set; if registration failed, events are dropped
 * with a log instead of throwing. Telemetry never blocks the agent
 * run and never throws into it.
 */

import type { TelemetryEventInput } from "../../../typescript/src/index.ts";

/** Truncate long strings the same way the other adapters do. */
export function truncate(text: string, limit = 200): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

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
] as const;

/** Pure: a short human-readable target for a tool call, from its args. */
export function describeToolTarget(tool: string, args: unknown): string {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    for (const field of TARGET_FIELDS) {
      const value = record[field];
      if (typeof value === "string" && value.trim() !== "") {
        return truncate(value);
      }
    }
  }
  if (args === undefined || args === null) return tool;
  try {
    const json = JSON.stringify(args);
    if (json && json !== "{}") {
      return truncate(json, 120);
    }
  } catch {
    // Fall through to the tool name.
  }
  return tool;
}

/** Short result string for a `tool.decision` event. */
export function summarizeText(value: unknown, limit = 200): string {
  if (value === undefined || value === null) return "ok";
  if (typeof value === "string") return value ? truncate(value, limit) : "ok";
  if (
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  ) {
    return "ok";
  }
  try {
    const json = JSON.stringify(value);
    if (!json) return "ok";
    return truncate(json, limit);
  } catch {
    const text = String(value);
    return text ? truncate(text, limit) : "ok";
  }
}

/**
 * FIFO background sender: tasks run in enqueue order on one promise
 * chain. `enqueue` never throws and never blocks the caller;
 * `flush` waits until the chain drains.
 */
export class PromiseQueue {
  private chain: Promise<void> = Promise.resolve();
  private readonly onError: (message: string) => void;

  constructor(onError: (message: string) => void) {
    this.onError = onError;
  }

  enqueue(task: () => Promise<void> | void): void {
    this.chain = this.chain.then(async () => {
      try {
        await task();
      } catch (err) {
        this.onError(
          `AAGATE: telemetry send failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  async flush(): Promise<void> {
    await this.chain;
  }
}
