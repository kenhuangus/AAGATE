/**
 * AAGATE hooks for the Claude Agent SDK (TypeScript).
 *
 * Maps Claude Code hook events onto AAGATE telemetry:
 *
 *   PreToolUse          -> tool.invocation (records the call, keyed by tool_use_id)
 *   PostToolUse         -> tool.decision, joined to the PreToolUse call by tool_use_id
 *   PostToolUseFailure  -> tool.decision with the failure (PostToolUse never
 *                          fires on failures, so this is the only record of a
 *                          failed call)
 *   SessionStart        -> register() once per session_id
 *   Stop / SessionEnd   -> final agent.heartbeat
 *
 * MCP tools arrive as ordinary tool names (`mcp__server__tool`) and are
 * reported verbatim as tool names. They are NOT routed through AAGATE's
 * tool-gateway: the gateway is an HTTP proxy, MCP is JSON-RPC with a
 * handshake, and that is a separate feature.
 *
 * The Claude Agent SDK is an optional peer dependency, never a forced
 * install: the SDK is only `import type`d here (erased at runtime) and is
 * lazy-imported inside {@link runClaudeWithAagate}. The pure mapping
 * functions and {@link AagateHookState} work — and are tested — without the
 * SDK installed.
 *
 * Hook callbacks must never block the agent: every telemetry send is
 * fire-and-forget (the POST is never awaited on the hook's critical path),
 * failures are logged, and a callback never throws.
 */

import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
  Options as ClaudeAgentOptions,
  PostToolUseFailureHookInput,
  PostToolUseHookInput,
  PreToolUseHookInput,
  SessionEndHookInput,
  SessionStartHookInput,
} from "@anthropic-ai/claude-agent-sdk";

import {
  AagateClient,
  buildHeartbeatEvent,
  buildToolCallEvent,
  type RegisterInput,
  type RegistrationResult,
  type TelemetryEventInput,
} from "../../../typescript/src/index.ts";

export type { TelemetryEventInput };

/** What the hook state needs from a client: register + post a raw event. */
export type TelemetrySink = {
  register(input: RegisterInput): Promise<RegistrationResult>;
  sendTelemetryEvent(event: TelemetryEventInput): Promise<void>;
};

export type ToolCallRecord = {
  tool: string;
  target: string;
  startedAt: string;
};

export type ToolDecisionInput = {
  toolUseId: string;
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
      tool_use_id: input.toolUseId,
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
] as const;

/** Pure: a short human-readable target for a tool call, from its input. */
export function describeToolTarget(tool: string, input: unknown): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const field of TARGET_FIELDS) {
      const value = record[field];
      if (typeof value === "string" && value.trim() !== "") {
        return value.length > 200 ? `${value.slice(0, 200)}…` : value;
      }
    }
  }
  if (input === undefined || input === null) return tool;
  try {
    const json = JSON.stringify(input);
    if (json && json !== "{}") {
      return json.length > 120 ? `${json.slice(0, 120)}…` : json;
    }
  } catch {
    // Fall through to the tool name.
  }
  return tool;
}

/**
 * Pure: environment for the Claude Code CLI child process. The SDK's `env`
 * option REPLACES the subprocess environment entirely, so the parent
 * environment must be spread in or the CLI loses PATH, HOME, and its API
 * key. Extra variables override inherited ones.
 */
export function mergeCliEnv(
  extra?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return { ...process.env, ...extra };
}

export type AagateHooksConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". */
  baseUrl: string;
  /** Agent name shown in AAGATE. No stable agent id: a fresh id is minted per session. */
  name?: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  /** Extra environment variables for the Claude Code CLI child process. */
  env?: Record<string, string | undefined>;
  /** Sink override for tests; defaults to a real AagateClient. */
  sink?: TelemetrySink;
  /** Logger for dropped telemetry; defaults to console.error. */
  onError?: (message: string) => void;
};

const noop = (): void => {};

export class AagateHookState {
  readonly pending = new Map<string, ToolCallRecord>();
  agentId?: string;
  sessionId?: string;

  private readonly sink: TelemetrySink;
  private readonly name: string;
  private readonly model?: string;
  private readonly version?: string;
  private readonly capabilities?: string[];
  private readonly onError: (message: string) => void;
  private registration: Promise<string | null> | null = null;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(config: AagateHooksConfig) {
    this.sink = config.sink ?? new AagateClient({ baseUrl: config.baseUrl });
    this.name = config.name ?? "Claude Code";
    this.model = config.model;
    this.version = config.version ?? "claude-agent-sdk";
    this.capabilities = config.capabilities ?? ["claude-code"];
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

  /** Register the session's agent, once per session_id. Fire-and-forget. */
  registerSession(sessionId: string, model?: string): void {
    if (sessionId === this.sessionId && this.registration) return;
    this.sessionId = sessionId;
    this.registration = this.sink
      .register({
        name: this.name,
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

  /** PreToolUse: record the call and emit tool.invocation. */
  onPreToolUse = (input: PreToolUseHookInput): HookJSONOutput => {
    try {
      const target = describeToolTarget(input.tool_name, input.tool_input);
      this.pending.set(input.tool_use_id, {
        tool: input.tool_name,
        target,
        startedAt: new Date().toISOString(),
      });
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildToolCallEvent(agentId, {
          tool: input.tool_name,
          target,
          result: "started",
        });
      });
    } catch (err) {
      this.onError(
        `AAGATE: PreToolUse hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { continue: true };
  };

  /**
   * PostToolUse: emit tool.decision joined to the PreToolUse call by
   * tool_use_id. Falls back to the hook input when the PreToolUse record
   * is missing (e.g. the session resumed mid-call).
   */
  onPostToolUse = (input: PostToolUseHookInput): HookJSONOutput => {
    try {
      const record = this.pending.get(input.tool_use_id);
      this.pending.delete(input.tool_use_id);
      const tool = record?.tool ?? input.tool_name;
      const target = record?.target ?? describeToolTarget(input.tool_name, input.tool_input);
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildToolDecisionEvent(agentId, {
          toolUseId: input.tool_use_id,
          tool,
          target,
          result: "ok",
          success: true,
          durationMs: input.duration_ms,
        });
      });
    } catch (err) {
      this.onError(
        `AAGATE: PostToolUse hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { continue: true };
  };

  /**
   * PostToolUseFailure: emit tool.decision for a failed call. PostToolUse
   * never fires on failures, so without this hook a failed call would have
   * an invocation and no outcome.
   */
  onPostToolUseFailure = (input: PostToolUseFailureHookInput): HookJSONOutput => {
    try {
      const record = this.pending.get(input.tool_use_id);
      this.pending.delete(input.tool_use_id);
      const tool = record?.tool ?? input.tool_name;
      const target = record?.target ?? describeToolTarget(input.tool_name, input.tool_input);
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildToolDecisionEvent(agentId, {
          toolUseId: input.tool_use_id,
          tool,
          target,
          result: `error: ${input.error}`,
          success: false,
          error: input.error,
          durationMs: input.duration_ms,
        });
      });
    } catch (err) {
      this.onError(
        `AAGATE: PostToolUseFailure hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { continue: true };
  };

  /** SessionStart: register the session's agent (once per session_id). */
  onSessionStart = (input: SessionStartHookInput): HookJSONOutput => {
    try {
      this.registerSession(input.session_id, input.model);
    } catch (err) {
      this.onError(
        `AAGATE: SessionStart hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { continue: true };
  };

  /** Stop: end-of-turn heartbeat. */
  onStop = (): HookJSONOutput => {
    try {
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, "Turn complete.");
      });
    } catch (err) {
      this.onError(
        `AAGATE: Stop hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { continue: true };
  };

  /** SessionEnd: final heartbeat, then clear pending calls. */
  onSessionEnd = (input: SessionEndHookInput): HookJSONOutput => {
    try {
      this.send(() => {
        const agentId = this.agentIdOrNull();
        if (!agentId) return null;
        return buildHeartbeatEvent(agentId, `Session ended: ${input.reason}.`);
      });
      this.pending.clear();
    } catch (err) {
      this.onError(
        `AAGATE: SessionEnd hook failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return { continue: true };
  };
}

/**
 * Build the Claude Agent SDK hooks record for AAGATE. One HookMatcher('*')
 * per event; the callbacks never block the agent and never throw.
 *
 * Returns the hook state alongside the record so callers can flush
 * in-flight telemetry on shutdown.
 */
export function aagateHooks(config: AagateHooksConfig): {
  hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  state: AagateHookState;
} {
  const state = new AagateHookState(config);
  // Each handler takes a narrower hook-input type than HookCallback's
  // HookInput; (input: never) accepts them all and the cast at the call
  // site is safe because the SDK only ever passes the matching input.
  const wrap =
    (fn: (input: never) => HookJSONOutput): HookCallback =>
    async (input) => fn(input as never);
  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {
    PreToolUse: [{ matcher: "*", hooks: [wrap(state.onPreToolUse)] }],
    PostToolUse: [{ matcher: "*", hooks: [wrap(state.onPostToolUse)] }],
    PostToolUseFailure: [{ matcher: "*", hooks: [wrap(state.onPostToolUseFailure)] }],
    SessionStart: [{ matcher: "*", hooks: [wrap(state.onSessionStart)] }],
    SessionEnd: [{ matcher: "*", hooks: [wrap(state.onSessionEnd)] }],
    Stop: [{ matcher: "*", hooks: [wrap(() => state.onStop())] }],
  };
  return { hooks, state };
}

export type RunClaudeWithAagateOptions = Omit<ClaudeAgentOptions, "hooks" | "env"> & {
  baseUrl: string;
  name?: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  /** Extra environment variables for the Claude Code CLI child process. */
  env?: Record<string, string | undefined>;
  onError?: (message: string) => void;
};

/**
 * Run one Claude Code session with AAGATE hooks attached, yielding SDK
 * messages as they arrive. The Claude Agent SDK is lazy-imported here, so
 * importing this module never requires the SDK to be installed.
 *
 * `env` is merged over `process.env`: the SDK's `env` option replaces the
 * child process environment entirely, so the parent environment is always
 * spread in first.
 */
export async function* runClaudeWithAagate(
  prompt: string,
  options: RunClaudeWithAagateOptions,
): AsyncGenerator<unknown, void, unknown> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const { baseUrl, name, model, version, capabilities, env, onError, ...sdkOptions } = options;
  const { hooks, state } = aagateHooks({
    baseUrl,
    name,
    model,
    version,
    capabilities,
    onError,
  });
  try {
    for await (const message of query({
      prompt,
      options: { ...sdkOptions, env: mergeCliEnv(env), hooks },
    })) {
      yield message;
    }
  } finally {
    await state.flush();
  }
}
