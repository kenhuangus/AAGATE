/**
 * AAGATE callbacks for Google ADK (TypeScript).
 *
 * Maps ADK agent callbacks onto AAGATE telemetry:
 *
 *   beforeAgentCallback -> register() once per invocationId, then a
 *                          "Run started." heartbeat; a heartbeat is
 *                          re-sent every 60 s while the run is active
 *   beforeToolCallback  -> tool.invocation, keyed by functionCallId
 *   afterToolCallback   -> tool.decision, joined to the invocation by
 *                          functionCallId
 *   afterAgentCallback  -> final "Run finished." heartbeat
 *
 * Callback signatures are pinned to `@google/adk@2.5.0` (verified
 * 2026-11-28 against the installed package): in 2.x the tool callbacks
 * take a single object argument `{tool, args, context}` /
 * `{tool, args, context, response}` and the agent callbacks take the
 * `Context` positionally. Older ADK versions used different shapes —
 * that is why the version is pinned in `package.json` and stated in
 * the README.
 *
 * `context.functionCallId` is the join key: ADK sets it from the
 * model's function-call id when it builds the tool context. When it is
 * missing, a synthetic id is used instead and the decision still joins,
 * because both callbacks share one pending record.
 *
 * There is no per-agent `onToolErrorCallback` in the TypeScript SDK
 * (only plugins have one). It is not needed: unlike Python, the
 * TypeScript tool runner catches a thrown tool error, turns it into a
 * `{error: message}` response, and still runs `afterToolCallback` —
 * so a failed call reaches `tool.decision` through `afterToolCallback`
 * with `response.error` set.
 *
 * MCP tools appear as ordinary ADK tools and are reported verbatim as
 * their tool names. They are NOT routed through AAGATE's tool-gateway:
 * the gateway is an HTTP proxy, MCP is JSON-RPC with a handshake, and
 * that is a separate feature.
 *
 * The ADK package (`@google/adk`) is an optional peer dependency,
 * never a forced install: the SDK is only `import type`d here (erased
 * at runtime) and is lazy-imported inside {@link runAdkWithAagate}.
 * The pure mapping functions and {@link AagateCallbackState} work —
 * and are tested — without the SDK installed.
 *
 * Callbacks must never block the agent run: every telemetry send is
 * fire-and-forget (the POST is never awaited on the callback's
 * critical path), failures are logged, and a callback never throws.
 * Every callback returns `undefined`, so ADK always proceeds with the
 * tool call.
 */

import type {
  AfterAgentCallback,
  AfterToolCallback,
  BaseTool,
  BeforeAgentCallback,
  BeforeToolCallback,
  Context,
} from "@google/adk";

import {
  AagateClient,
  buildHeartbeatEvent,
  buildToolCallEvent,
  type RegisterInput,
  type RegistrationResult,
  type TelemetryEventInput,
} from "../../../typescript/src/index.ts";

export type { TelemetryEventInput };

/** Pinned ADK version. Callback signatures differ across ADK versions. */
export const ADK_VERSION = "2.5.0";

/** What the callback state needs from a client: register + post a raw event. */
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

export type ToolDecisionInput = {
  functionCallId: string;
  tool: string;
  target: string;
  /** "ok" on success, "error: <detail>" on failure. */
  result: string;
  success: boolean;
  error?: string;
  durationMs?: number;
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

/**
 * A tool result that carries an `error` is a failed call. The
 * TypeScript tool runner normalizes a raised tool exception into an
 * `{error: message}` response before the after-tool callbacks run, and
 * a tool may also return an error object as its result.
 */
export function responseError(response: unknown): string | undefined {
  if (response && typeof response === "object" && !Array.isArray(response)) {
    const error = (response as Record<string, unknown>).error;
    if (typeof error === "string" && error !== "") return error;
    if (error !== undefined && error !== null) return String(error);
  }
  return undefined;
}

export type AagateCallbacksConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". */
  baseUrl: string;
  /** Agent name shown in AAGATE. No stable agent id: a fresh id is minted per run. */
  name?: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  /** Heartbeat interval while a run is active, in ms. Default 60,000. */
  heartbeatIntervalMs?: number;
  /** Sink override for tests; defaults to a real AagateClient. */
  sink?: TelemetrySink;
  /** Logger for dropped telemetry; defaults to console.error. */
  onError?: (message: string) => void;
};

export class AagateCallbackState {
  readonly pending = new Map<string, ToolCallRecord>();
  agentId?: string;
  invocationId?: string;

  private readonly sink: TelemetrySink;
  private readonly name: string;
  private readonly model?: string;
  private readonly version?: string;
  private readonly capabilities?: string[];
  private readonly heartbeatIntervalMs: number;
  private readonly onError: (message: string) => void;
  private registration: Promise<string | null> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private callCounter = 0;

  constructor(config: AagateCallbacksConfig) {
    this.sink = config.sink ?? new AagateClient({ baseUrl: config.baseUrl });
    this.name = config.name ?? "ADK Agent";
    this.model = config.model;
    this.version = config.version ?? `google-adk-${ADK_VERSION}`;
    this.capabilities = config.capabilities ?? ["google-adk"];
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? 60_000;
    this.onError = config.onError ?? ((message) => console.error(message));
  }

  /** Await all in-flight telemetry sends. Used by tests and graceful shutdown. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  /**
   * Queue a telemetry event for sending. The send is gated on registration:
   * events built before register() resolves wait for the agent id, and are
   * dropped (with a log) if registration failed. Never throws.
   */
  send(buildEvent: () => TelemetryEventInput | null): void {
    const task = (async () => {
      try {
        const agentId = await this.registration;
        if (!agentId) {
          this.onError("AAGATE: dropping telemetry event, agent not registered.");
          return;
        }
        const event = buildEvent();
        if (!event) return;
        await this.sink.sendTelemetryEvent(event);
      } catch (err) {
        this.onError(
          `AAGATE: telemetry send failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
    this.inFlight.add(task);
    void task.finally(() => {
      this.inFlight.delete(task);
    });
  }

  /** Register the run's agent, once per invocationId. Fire-and-forget. */
  registerInvocation(invocationId: string, agentName?: string, model?: string): void {
    if (invocationId === this.invocationId && this.registration) return;
    this.invocationId = invocationId;
    this.registration = this.sink
      .register({
        name: agentName ?? this.name,
        model: model ?? this.model ?? "unknown",
        version: this.version,
        capabilities: this.capabilities,
      })
      .then((result) => {
        this.agentId = result.agentId;
        return result.agentId;
      })
      .catch((err: unknown) => {
        this.onError(
          `AAGATE: registration failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      });
  }

  private agentIdOrNull(): string | null {
    return this.agentId ?? null;
  }

  /**
   * Heartbeat every `heartbeatIntervalMs` while the run is active.
   * The timer is cleared by {@link onAfterAgent}.
   */
  private startHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) return;
    const timer = setInterval(() => {
      this.send(() => {
        const agentId = this.agentIdOrNull();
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

  private nextCallId(tool: string, context: Context): string {
    this.callCounter += 1;
    const callId = context.functionCallId;
    if (typeof callId === "string" && callId !== "") return callId;
    return `synthetic-${tool}-${this.callCounter}`;
  }

  private lookupRecord(
    tool: string,
    context: Context,
  ): { record: ToolCallRecord | undefined; callId: string } {
    const callId = context.functionCallId;
    if (typeof callId === "string" && callId !== "") {
      const record = this.pending.get(callId);
      if (record) this.pending.delete(callId);
      return { record, callId };
    }
    // No call id on this side (synthetic ids differ per callback), so
    // fall back to the most recent pending record for this tool.
    const entries = [...this.pending.entries()].reverse();
    for (const [key, record] of entries) {
      if (record.tool === tool) {
        this.pending.delete(key);
        return { record, callId: record.callId };
      }
    }
    return { record: undefined, callId: `synthetic-${tool}-unknown` };
  }

  private durationMs(record: ToolCallRecord | undefined): number | undefined {
    if (!record) return undefined;
    return Math.max(0, Date.now() - record.startedAt);
  }

  /** beforeAgentCallback: register the run, heartbeat, start the timer. */
  onBeforeAgent = (context: Context): undefined => {
    try {
      const invocationId = context.invocationId;
      if (invocationId) {
        this.registerInvocation(invocationId, context.agentName);
        this.startHeartbeat();
      }
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, "Run started.");
      });
    } catch (err) {
      this.onError(
        `AAGATE: before_agent callback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  };

  /** afterAgentCallback: final heartbeat, stop the timer, clear pending. */
  onAfterAgent = (_context: Context): undefined => {
    try {
      this.stopHeartbeat();
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, "Run finished.");
      });
      this.pending.clear();
    } catch (err) {
      this.onError(
        `AAGATE: after_agent callback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  };

  /** beforeToolCallback: record the call and emit tool.invocation. */
  onBeforeTool = (params: {
    tool: BaseTool;
    args: Record<string, unknown>;
    context: Context;
  }): undefined => {
    try {
      const name = params.tool.name ?? "unknown";
      const target = describeToolTarget(name, params.args);
      const callId = this.nextCallId(name, params.context);
      this.pending.set(callId, {
        tool: name,
        target,
        startedAt: Date.now(),
        callId,
      });
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildToolCallEvent(agentId, {
          tool: name,
          target,
          result: "started",
        });
      });
    } catch (err) {
      this.onError(
        `AAGATE: before_tool callback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  };

  /**
   * afterToolCallback: emit tool.decision joined to the beforeTool call
   * by functionCallId. A `response.error` marks the call failed — the
   * TypeScript runner normalizes thrown tool errors into that shape,
   * so this is also the record of failed calls.
   */
  onAfterTool = (params: {
    tool: BaseTool;
    args: Record<string, unknown>;
    context: Context;
    response: Record<string, unknown>;
  }): undefined => {
    try {
      const name = params.tool.name ?? "unknown";
      // The pending record was keyed by the same functionCallId, so
      // the lookup pops it; without an id it falls back to the most
      // recent pending record for this tool.
      const { record, callId } = this.lookupRecord(name, params.context);
      const toolName = record?.tool ?? name;
      const target = record?.target ?? describeToolTarget(name, params.args);
      const durationMs = this.durationMs(record);
      const error = responseError(params.response);
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildToolDecisionEvent(agentId, {
          functionCallId: callId,
          tool: toolName,
          target,
          result:
            error === undefined
              ? summarizeResult(params.response)
              : `error: ${error}`,
          success: error === undefined,
          ...(error !== undefined ? { error } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      });
    } catch (err) {
      this.onError(
        `AAGATE: after_tool callback failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  };
}

/**
 * Build the ADK callbacks for AAGATE. Returns the callbacks alongside
 * the state so callers can flush in-flight telemetry on shutdown.
 * Spread `callbacks` into the `LlmAgent` constructor:
 *
 * ```ts
 * const { callbacks, state } = aagateCallbacks({ baseUrl: "http://localhost:9002" });
 * const agent = new LlmAgent({ name: "WeatherAgent", model, tools, ...callbacks });
 * ```
 */
export function aagateCallbacks(config: AagateCallbacksConfig): {
  callbacks: {
    beforeAgentCallback: BeforeAgentCallback;
    afterAgentCallback: AfterAgentCallback;
    beforeToolCallback: BeforeToolCallback;
    afterToolCallback: AfterToolCallback;
  };
  state: AagateCallbackState;
} {
  const state = new AagateCallbackState(config);
  return {
    callbacks: {
      beforeAgentCallback: state.onBeforeAgent,
      afterAgentCallback: state.onAfterAgent,
      beforeToolCallback: state.onBeforeTool,
      afterToolCallback: state.onAfterTool,
    },
    state,
  };
}

export type RunAdkWithAagateOptions = {
  /** Callback state from {@link aagateCallbacks}, flushed on exit. */
  state: AagateCallbackState;
  userId?: string;
};

/**
 * Run one ADK agent turn with AAGATE callbacks attached, yielding ADK
 * events as they arrive. `agent` is a pre-built `LlmAgent` (or any
 * runnable root node) constructed with the callbacks from
 * {@link aagateCallbacks}. The ADK package is lazy-imported here, so
 * importing this module never requires the SDK to be installed.
 */
export async function* runAdkWithAagate(
  agent: unknown,
  prompt: string,
  options: RunAdkWithAagateOptions,
): AsyncGenerator<unknown, void, unknown> {
  const { InMemoryRunner } = await import("@google/adk");
  const runner = new InMemoryRunner({ agent: agent as never });
  try {
    for await (const event of runner.runEphemeral({
      userId: options.userId ?? "user-1",
      newMessage: { role: "user", parts: [{ text: prompt }] },
    })) {
      yield event;
    }
  } finally {
    await options.state.flush();
  }
}
