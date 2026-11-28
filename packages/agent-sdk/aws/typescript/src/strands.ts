/**
 * AAGATE hooks for the Strands Agents SDK (TypeScript).
 *
 * Maps Strands agent lifecycle hooks onto AAGATE telemetry:
 *
 *   BeforeInvocationEvent -> register() on first invocation, then a
 *                            "Run started." heartbeat; a heartbeat is
 *                            re-sent every 60 s while the invocation
 *                            is active
 *   BeforeToolCallEvent   -> tool.invocation, keyed by toolUseId
 *   AfterToolCallEvent    -> tool.decision, joined to the invocation
 *                            by toolUseId
 *   AfterInvocationEvent  -> final "Run finished." heartbeat
 *
 * Hook events and field names are pinned to
 * `@strands-agents/sdk@1.27.0` (verified 2026-11-28 against the
 * installed package): `BeforeToolCallEvent` / `AfterToolCallEvent`
 * carry `toolUse` (`{name, toolUseId, input}`); the after-event
 * additionally carries `result` (a `ToolResultBlock` with `content`
 * and `status`) and `error`. Every hook callback catches everything
 * and never throws — the adapter is notify-only and cannot fail,
 * block, or cancel a tool call. (It also never sets `cancel`.)
 *
 * NOTE: unlike the Python SDK, the TypeScript SDK takes no `hooks`
 * option on the `Agent` constructor — hooks attach with
 * `agent.addHook(EventClass, callback)`. {@link aagateHooks} returns
 * an `attach(agent)` helper that does that for all four events.
 *
 * The Strands SDK is an optional peer dependency, never a forced
 * install: its types are `import type`d only (erased at runtime) and
 * the event classes are lazy-imported inside `attach`. The pure
 * mapping functions and {@link AagateStrandsState} work — and are
 * tested — without the SDK installed. A stub model is enough to drive
 * a real `Agent` end to end with no AWS account and no model key (see
 * `real-wiring.test.ts`); Ollama works as a real local model but is
 * not required.
 *
 * Strands also ships built-in OpenTelemetry
 * (`StrandsTelemetry().setupOtlpExporter()`), which is the other
 * route to AAGATE: point it at the OTLP receiver
 * (`POST /api/otel/v1/traces`) instead of these hooks. The hooks path
 * here is the direct one — no collector, no OTel plumbing — and is
 * what this module implements.
 */

import type {
  AfterInvocationEvent,
  AfterToolCallEvent,
  Agent,
  BeforeInvocationEvent,
  BeforeToolCallEvent,
} from "@strands-agents/sdk";

import {
  AagateClient,
  buildHeartbeatEvent,
  buildToolCallEvent,
  type RegisterInput,
  type RegistrationResult,
  type TelemetryEventInput,
} from "../../../typescript/src/index.ts";

import {
  buildToolDecisionEvent,
  describeToolTarget,
  PromiseQueue,
  summarizeText,
  truncate,
} from "./common.ts";

/** Pinned Strands version. Hook event names and fields come from the installed package. */
export const STRANDS_VERSION = "1.27.0";

/** What the hook state needs from a client: register + post a raw event. */
export type TelemetrySink = {
  register(input: RegisterInput): Promise<RegistrationResult>;
  sendTelemetryEvent(event: TelemetryEventInput): Promise<void>;
};

export type ToolCallRecord = {
  tool: string;
  target: string;
  startedAt: number;
  callId: string;
};

type ToolUseLike = {
  name?: unknown;
  toolUseId?: unknown;
  input?: unknown;
};

function toolUseFields(toolUse: unknown): {
  name: string;
  callId: string;
  input: unknown;
} {
  if (toolUse && typeof toolUse === "object") {
    const record = toolUse as ToolUseLike;
    return {
      name: typeof record.name === "string" ? record.name : "unknown",
      callId: typeof record.toolUseId === "string" ? record.toolUseId : "",
      input: record.input,
    };
  }
  return { name: "unknown", callId: "", input: undefined };
}

/**
 * Pure: (result, success, error) for an `AfterToolCallEvent`.
 *
 * A tool result is a list of content blocks (`{text: ...}` /
 * `{json: ...}`); text blocks are joined. An error, or a
 * `status === "error"` result, marks the call failed.
 */
export function describeToolResult(
  result: unknown,
  error: unknown,
): { result: string; success: boolean; error?: string } {
  if (error instanceof Error) {
    return { result: `error: ${error.message}`, success: false, error: error.message };
  }
  if (error !== undefined && error !== null) {
    const text = String(error);
    return { result: `error: ${text}`, success: false, error: text };
  }
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (record.status === "error") {
      const text = resultText(record.content);
      const detail = text !== "" && text !== "ok" ? text : "tool returned an error status";
      return { result: `error: ${detail}`, success: false, error: detail };
    }
    return { result: summarizeText(resultText(record.content)), success: true };
  }
  return { result: summarizeText(result), success: true };
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    return content === undefined || content === null ? "" : summarizeText(content);
  }
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      const record = block as Record<string, unknown>;
      if (typeof record.text === "string") {
        parts.push(record.text);
      } else if ("json" in record) {
        parts.push(summarizeText(record.json, 120));
      }
    } else if (block !== undefined && block !== null) {
      parts.push(String(block));
    }
  }
  return parts.filter((part) => part !== "").join("\n");
}

export type AagateStrandsStateConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". */
  baseUrl: string;
  name?: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  /** Heartbeat interval while an invocation is active, in ms. Default 60,000. */
  heartbeatIntervalMs?: number;
  /** Sink override for tests; defaults to a real AagateClient. */
  sink?: TelemetrySink;
  /** Logger for dropped telemetry; defaults to console.error. */
  onError?: (message: string) => void;
};

export class AagateStrandsState {
  readonly pending = new Map<string, ToolCallRecord>();
  agentId?: string;

  private readonly sink: TelemetrySink;
  private readonly name: string;
  private readonly model?: string;
  private readonly version: string;
  private readonly capabilities: string[];
  private readonly heartbeatIntervalMs: number;
  private readonly onError: (message: string) => void;
  private readonly queue: PromiseQueue;
  private registeredName?: string;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private callCounter = 0;

  constructor(config: AagateStrandsStateConfig) {
    this.sink = config.sink ?? new AagateClient({ baseUrl: config.baseUrl });
    this.name = config.name ?? "Strands Agent";
    this.model = config.model;
    this.version = config.version ?? `strands-agents-${STRANDS_VERSION}`;
    this.capabilities = config.capabilities ?? ["strands-agents"];
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? 60_000;
    this.onError = config.onError ?? ((message) => console.error(message));
    this.queue = new PromiseQueue(this.onError);
  }

  /** Await all queued telemetry sends. Used by tests and shutdown. */
  async flush(): Promise<void> {
    await this.queue.flush();
  }

  /**
   * Queue a telemetry event for sending. The send is gated on
   * registration: events built before register() resolves wait for
   * the agent id, and are dropped (with a log) if registration
   * failed. Never throws.
   */
  send(buildEvent: () => TelemetryEventInput | null): void {
    this.queue.enqueue(async () => {
      if (!this.agentId) {
        this.onError("AAGATE: dropping telemetry event, agent not registered.");
        return;
      }
      const event = buildEvent();
      if (!event) return;
      await this.sink.sendTelemetryEvent(event);
    });
  }

  /** Register the agent once per agent name. Fire-and-forget. */
  private register(agentName?: string, model?: string): void {
    const name = agentName ?? this.name;
    if (name === this.registeredName) return;
    this.registeredName = name;
    this.queue.enqueue(async () => {
      try {
        const result = await this.sink.register({
          name,
          model: model ?? this.model ?? "unknown",
          version: this.version,
          capabilities: this.capabilities,
        });
        this.agentId = result.agentId;
      } catch (err) {
        this.onError(
          `AAGATE: registration failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  /**
   * Heartbeat every `heartbeatIntervalMs` while an invocation is
   * active. The timer is cleared by {@link onAfterInvocation}.
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) return;
    const timer = setInterval(() => {
      this.send(() => {
        const agentId = this.agentId;
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, "Run active.");
      });
    }, this.heartbeatIntervalMs);
    if (typeof timer === "object" && "unref" in timer) {
      (timer as { unref(): void }).unref();
    }
    this.heartbeatTimer = timer;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** BeforeInvocationEvent: register the run, heartbeat, start the timer. */
  onBeforeInvocation = (event: BeforeInvocationEvent): void => {
    try {
      const agent = (event as { agent?: { name?: unknown } }).agent;
      const agentName = typeof agent?.name === "string" ? agent.name : undefined;
      this.register(agentName, this.model);
      this.startHeartbeat();
      this.send(() => {
        const agentId = this.agentId;
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, "Run started.");
      });
    } catch (err) {
      this.onError(
        `AAGATE: before_invocation hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /** AfterInvocationEvent: final heartbeat, stop the timer, clear pending. */
  onAfterInvocation = (_event: AfterInvocationEvent): void => {
    try {
      this.stopHeartbeat();
      this.send(() => {
        const agentId = this.agentId;
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, "Run finished.");
      });
      this.pending.clear();
    } catch (err) {
      this.onError(
        `AAGATE: after_invocation hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /** BeforeToolCallEvent: record the call and emit tool.invocation. */
  onBeforeToolCall = (event: BeforeToolCallEvent): void => {
    try {
      const { name, callId: rawCallId, input } = toolUseFields(
        (event as { toolUse?: unknown }).toolUse,
      );
      const callId =
        rawCallId !== "" ? rawCallId : `synthetic-${name}-${(this.callCounter += 1)}`;
      const target = describeToolTarget(name, input);
      this.pending.set(callId, { tool: name, target, startedAt: Date.now(), callId });
      this.send(() => {
        const agentId = this.agentId;
        if (!agentId) return null;
        return buildToolCallEvent(agentId, { tool: name, target, result: "started" });
      });
    } catch (err) {
      this.onError(
        `AAGATE: before_tool_call hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /**
   * AfterToolCallEvent: emit tool.decision joined to the beforeTool
   * call by toolUseId. An `error`, or a result with
   * `status === "error"`, marks the call failed.
   */
  onAfterToolCall = (event: AfterToolCallEvent): void => {
    try {
      const { name, callId: rawCallId } = toolUseFields(
        (event as { toolUse?: unknown }).toolUse,
      );
      let callId = rawCallId;
      let record = callId !== "" ? this.pending.get(callId) : undefined;
      if (record) this.pending.delete(callId);
      if (!record) {
        // No toolUseId on this side: fall back to the most recent
        // pending record for this tool.
        const entries = [...this.pending.entries()].reverse();
        for (const [key, candidate] of entries) {
          if (candidate.tool === name) {
            this.pending.delete(key);
            record = candidate;
            callId = candidate.callId;
            break;
          }
        }
      }
      if (callId === "") callId = `synthetic-${name}-unknown`;
      const toolName = record?.tool ?? name;
      const target = record?.target ?? name;
      const durationMs = record ? Math.max(0, Date.now() - record.startedAt) : undefined;
      const { result, success, error } = describeToolResult(
        (event as { result?: unknown }).result,
        (event as { error?: unknown }).error,
      );
      this.send(() => {
        const agentId = this.agentId;
        if (!agentId) return null;
        return buildToolDecisionEvent(agentId, {
          functionCallId: callId,
          tool: toolName,
          target,
          result,
          success,
          ...(error !== undefined ? { error } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      });
    } catch (err) {
      this.onError(
        `AAGATE: after_tool_call hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
}

export type AagateHooksConfig = AagateStrandsStateConfig;

/**
 * Build the Strands hooks for AAGATE. Returns the state alongside an
 * `attach(agent)` helper — the TypeScript SDK has no `hooks` option
 * on the `Agent` constructor, so hooks attach with
 * `agent.addHook(EventClass, callback)`:
 *
 * ```ts
 * const { state, attach } = aagateHooks({ baseUrl: "http://localhost:9002" });
 * const agent = new Agent({ name: "WeatherAgent", model, tools });
 * await attach(agent);
 * const result = await agent.invoke("What is the weather in Paris?");
 * await state.flush();
 * ```
 *
 * `attach` lazy-imports the Strands SDK, so calling `aagateHooks`
 * never requires it to be installed. `aagateHooks` itself is
 * synchronous; `attach` is async only because of that import.
 */
export function aagateHooks(config: AagateHooksConfig): {
  state: AagateStrandsState;
  attach: (agent: Agent) => Promise<void>;
} {
  const state = new AagateStrandsState(config);
  return {
    state,
    attach: async (agent: Agent): Promise<void> => {
      const {
        AfterInvocationEvent,
        AfterToolCallEvent,
        BeforeInvocationEvent,
        BeforeToolCallEvent,
      } = await import("@strands-agents/sdk");
      agent.addHook(BeforeInvocationEvent, state.onBeforeInvocation);
      agent.addHook(AfterInvocationEvent, state.onAfterInvocation);
      agent.addHook(BeforeToolCallEvent, state.onBeforeToolCall);
      agent.addHook(AfterToolCallEvent, state.onAfterToolCall);
    },
  };
}
