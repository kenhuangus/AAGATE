/**
 * AAGATE wrapper for Amazon Bedrock Agents (TypeScript).
 *
 * Maps a Bedrock agent run onto AAGATE telemetry by capturing the
 * `invoke_agent(enableTrace=True)` response stream live:
 *
 *   trace.orchestrationTrace.invocationInput -> tool.invocation
 *   trace.orchestrationTrace.observation     -> tool.decision, joined
 *                                                to the invocation by
 *                                                traceId
 *   trace.failureTrace                      -> tool.decision with the
 *                                                failure (or an anomaly
 *                                                event when no call is
 *                                                pending)
 *   trace.guardrailTrace (INTERVENED) -> policy.violation
 *
 * The trace exists ONLY in the response stream and is not persisted —
 * if the caller does not capture it, it is gone. This wrapper is the
 * capture point: it yields every stream event unchanged (`chunk`,
 * `trace`, `files`, `returnControl`) so existing `for await (const
 * event of response.completion)` code works untouched, and reports
 * telemetry as a side effect while the stream is consumed.
 *
 * Trace shapes are pinned to
 * `@aws-sdk/client-bedrock-agent-runtime@3.1179.0` (verified
 * 2026-11-28 against the installed package): `TracePart` carries
 * `agentId` / `agentAliasId` / `agentVersion` / `sessionId` and a
 * `trace` union; an `orchestrationTrace` carries exactly one of
 * `invocationInput` / `observation` / `rationale` /
 * `modelInvocationInput` / `modelInvocationOutput` per event. The
 * invocation and its observation arrive as separate trace events;
 * both carry the step's `traceId`, which is the join key. When the
 * `traceId` is missing, the decision falls back to the most recent
 * pending record.
 *
 * NOTE: the AWS docs show an `agentName` field on `TracePart`, but
 * the SDK's `TracePart` type has no such member, so a live run
 * registers under `bedrock-agent-<agentId>` unless a friendlier
 * `name` is passed to the tracer.
 *
 * The AWS SDK is an optional peer dependency, never a forced install:
 * its types are `import type`d only (erased at runtime) and
 * `InvokeAgentCommand` is lazy-imported inside
 * {@link runBedrockWithAagate}. The pure mapping functions and
 * {@link AagateBedrockTracer} work — and are tested — without the SDK
 * installed.
 *
 * The wrapper is notify-only: telemetry sends run on a background
 * promise chain, failures are logged, and no telemetry failure ever
 * throws into the host run. A failure of the `send` itself, or an
 * error event in the stream, still propagates to the caller — those
 * are the host run's own failures, not telemetry's.
 */

import type {
  BedrockAgentRuntimeClient,
  InvocationInput,
  Observation,
  ResponseStream,
  Trace,
  TracePart,
} from "@aws-sdk/client-bedrock-agent-runtime";

import {
  AagateClient,
  buildHeartbeatEvent,
  buildReportEvent,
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

/** Pinned AWS SDK version. Trace shapes come from its service model. */
export const BOTO3_VERSION = "3.1179.0";

/** What the tracer needs from a client: register + post a raw event. */
export type TelemetrySink = {
  register(input: RegisterInput): Promise<RegistrationResult>;
  sendTelemetryEvent(event: TelemetryEventInput): Promise<void>;
};

export type ToolCallRecord = {
  tool: string;
  target: string;
  startedAt: number;
  callId: string;
  extra?: Record<string, unknown>;
};

function parametersAsDict(
  invocationInput: InvocationInput,
): Record<string, unknown> {
  const actionGroup = invocationInput.actionGroupInvocationInput;
  const args: Record<string, unknown> = {};
  for (const parameter of actionGroup?.parameters ?? []) {
    if (parameter.name) args[parameter.name] = parameter.value;
  }
  if (actionGroup?.apiPath) args.apiPath = actionGroup.apiPath;
  if (actionGroup?.verb) args.verb = actionGroup.verb;
  return args;
}

/**
 * Pure: (tool, target, extra payload fields) for an invocationInput.
 *
 * Action groups report as `<actionGroupName>.<function>`; a
 * knowledge-base lookup reports as `knowledge-base-lookup` with the
 * query as target; code-interpreter and collaborator calls report
 * under their own names.
 */
export function describeInvocation(invocationInput: InvocationInput): {
  tool: string;
  target: string;
  extra: Record<string, unknown>;
} {
  const actionGroup = invocationInput.actionGroupInvocationInput;
  if (actionGroup) {
    const group = actionGroup.actionGroupName ?? "action-group";
    const tool = actionGroup.function ? `${group}.${actionGroup.function}` : group;
    return { tool, target: describeToolTarget(tool, parametersAsDict(invocationInput)), extra: {} };
  }

  const knowledgeBase = invocationInput.knowledgeBaseLookupInput;
  if (knowledgeBase) {
    const extra: Record<string, unknown> = {};
    if (knowledgeBase.knowledgeBaseId) {
      extra.knowledgeBaseId = knowledgeBase.knowledgeBaseId;
    }
    return {
      tool: "knowledge-base-lookup",
      target: knowledgeBase.text ? truncate(knowledgeBase.text) : "knowledge-base-lookup",
      extra,
    };
  }

  const code = invocationInput.codeInterpreterInvocationInput;
  if (code) {
    const firstLine = code.code?.split("\n").find((line) => line.trim() !== "") ?? "";
    return {
      tool: "code-interpreter",
      target: firstLine ? truncate(firstLine) : "code-interpreter",
      extra: {},
    };
  }

  const collaborator = invocationInput.agentCollaboratorInvocationInput;
  if (collaborator) {
    const name = collaborator.agentCollaboratorName ?? "collaborator";
    const text = collaborator.input?.text;
    return {
      tool: `collaborator/${name}`,
      target: text ? truncate(text) : `collaborator/${name}`,
      extra: {},
    };
  }

  return { tool: "unknown", target: "unknown", extra: {} };
}

function referenceSummary(references: unknown): string {
  if (!Array.isArray(references)) return "no references";
  if (references.length === 0) return "no references";
  const first = references[0] as Record<string, unknown> | undefined;
  const content = first?.content as Record<string, unknown> | undefined;
  const text = content?.text;
  const summary = `retrieved ${references.length} reference${references.length !== 1 ? "s" : ""}`;
  if (typeof text === "string" && text.trim() !== "") {
    return `${summary}: ${truncate(text.trim(), 120)}`;
  }
  return summary;
}

/**
 * Pure: (tool, result, success, error) for an observation.
 *
 * `tool` is only a fallback name, used when the invocation was missed
 * (e.g. the stream was joined mid-run) and no pending record exists
 * to join on. The normal path joins on `traceId` and keeps the
 * invocation's tool and target.
 */
export function describeObservation(observation: Observation): {
  tool: string;
  result: string;
  success: boolean;
  error?: string;
} {
  const actionGroup = observation.actionGroupInvocationOutput;
  if (actionGroup) {
    return { tool: "action-group", result: summarizeText(actionGroup.text), success: true };
  }

  const knowledgeBase = observation.knowledgeBaseLookupOutput;
  if (knowledgeBase) {
    return {
      tool: "knowledge-base-lookup",
      result: referenceSummary(knowledgeBase.retrievedReferences),
      success: true,
    };
  }

  const code = observation.codeInterpreterInvocationOutput;
  if (code) {
    if (code.executionError) {
      return {
        tool: "code-interpreter",
        result: `error: ${code.executionError}`,
        success: false,
        error: code.executionError,
      };
    }
    if (code.executionTimeout) {
      return {
        tool: "code-interpreter",
        result: "error: execution timed out",
        success: false,
        error: "execution timed out",
      };
    }
    return {
      tool: "code-interpreter",
      result: summarizeText(code.executionOutput),
      success: true,
    };
  }

  const collaborator = observation.agentCollaboratorInvocationOutput;
  if (collaborator) {
    return {
      tool: `collaborator/${collaborator.agentCollaboratorName ?? "collaborator"}`,
      result: summarizeText(collaborator.output?.text),
      success: true,
    };
  }

  return { tool: "unknown", result: "ok", success: true };
}

export type AagateBedrockTracerConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". */
  baseUrl: string;
  agentId?: string;
  agentAliasId?: string;
  /** Friendly agent name; defaults to `bedrock-agent-<agentId>`. */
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

export class AagateBedrockTracer {
  readonly pending = new Map<string, ToolCallRecord>();
  agentId?: string;
  sessionId?: string;

  private readonly sink: TelemetrySink;
  private readonly configAgentId?: string;
  private readonly configAgentAliasId?: string;
  private readonly name?: string;
  private readonly model: string;
  private readonly version: string;
  private readonly capabilities: string[];
  private readonly heartbeatIntervalMs: number;
  private readonly onError: (message: string) => void;
  private readonly queue: PromiseQueue;
  private registered = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private callCounter = 0;

  constructor(config: AagateBedrockTracerConfig) {
    this.sink = config.sink ?? new AagateClient({ baseUrl: config.baseUrl });
    this.configAgentId = config.agentId;
    this.configAgentAliasId = config.agentAliasId;
    this.name = config.name;
    this.model = config.model ?? "unknown";
    this.version = config.version ?? "unknown";
    this.capabilities = config.capabilities ?? ["bedrock-agents"];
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

  /**
   * Register the agent on the first trace of a session. Bedrock
   * agents have a stable server-side identity (agentId + alias).
   */
  private register(tracePart: TracePart): void {
    if (this.registered) return;
    this.registered = true;
    const agentId = tracePart.agentId ?? this.configAgentId ?? "unknown";
    const version = tracePart.agentVersion ?? this.version;
    if (typeof tracePart.sessionId === "string" && tracePart.sessionId !== "") {
      this.sessionId = tracePart.sessionId;
    }
    // The SDK's TracePart type has no agentName member (see the module
    // note), so a live run registers under bedrock-agent-<agentId>
    // unless a friendlier name was passed to the tracer.
    const name = this.name ?? `bedrock-agent-${agentId}`;
    this.queue.enqueue(async () => {
      try {
        const result = await this.sink.register({
          name,
          model: this.model,
          version,
          capabilities: this.capabilities,
        });
        this.agentId = result.agentId;
      } catch (err) {
        this.onError(
          `AAGATE: registration failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
    this.startHeartbeat();
    this.send(() => {
      const agentId = this.agentId;
      if (!agentId) return null;
      return buildHeartbeatEvent(agentId, "Run started.");
    });
  }

  /**
   * Heartbeat every `heartbeatIntervalMs` while the run is active.
   * The timer is cleared by {@link finish}.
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

  /** End of stream: final heartbeat, stop the timer, flush sends. */
  async finish(): Promise<void> {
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
        `AAGATE: finish failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      await this.flush();
    }
  }

  /** Process one stream event. Only `trace` events report telemetry. Never throws. */
  processEvent(event: ResponseStream): void {
    try {
      const tracePart = event.trace;
      if (!tracePart) return;
      this.processTracePart(tracePart);
    } catch (err) {
      this.onError(
        `AAGATE: trace processing failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Process one TracePart. Never throws. */
  processTracePart(tracePart: TracePart): void {
    try {
      this.register(tracePart);
      const trace = tracePart.trace;
      if (!trace) return;
      const orchestration = (trace as Trace).orchestrationTrace;
      if (orchestration) {
        this.processOrchestration(orchestration);
        return;
      }
      const failure = (trace as Trace).failureTrace;
      if (failure) {
        this.processFailure(failure);
        return;
      }
      const guardrail = (trace as Trace).guardrailTrace;
      if (guardrail) {
        this.processGuardrail(guardrail);
        return;
      }
      // preProcessingTrace, postProcessingTrace,
      // routingClassifierTrace, customOrchestrationTrace: no tool
      // calls, nothing to report.
    } catch (err) {
      this.onError(
        `AAGATE: trace processing failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private nextCallId(tool: string, traceId?: string): string {
    if (typeof traceId === "string" && traceId !== "") return traceId;
    this.callCounter += 1;
    return `synthetic-${tool}-${this.callCounter}`;
  }

  private lookupRecord(
    tool: string,
    traceId?: string,
  ): { record: ToolCallRecord | undefined; callId: string } {
    if (typeof traceId === "string" && traceId !== "") {
      const record = this.pending.get(traceId);
      if (record) this.pending.delete(traceId);
      return { record, callId: traceId };
    }
    // No traceId: the observation carries no tool name, so it belongs
    // to the most recently started call that is still open.
    const entries = [...this.pending.entries()];
    const last = entries[entries.length - 1];
    if (last) {
      this.pending.delete(last[0]);
      return { record: last[1], callId: last[1].callId };
    }
    return { record: undefined, callId: `synthetic-${tool}-unknown` };
  }

  private durationMs(record: ToolCallRecord | undefined): number | undefined {
    if (!record) return undefined;
    return Math.max(0, Date.now() - record.startedAt);
  }

  private processOrchestration(
    orchestration: NonNullable<Trace["orchestrationTrace"]>,
  ): void {
    if (orchestration.invocationInput) {
      this.processInvocation(orchestration.invocationInput);
      return;
    }
    if (orchestration.observation) {
      this.processObservation(orchestration.observation);
      return;
    }
    // rationale / modelInvocationInput / modelInvocationOutput: no
    // tool call, nothing to report.
  }

  private processInvocation(invocationInput: InvocationInput): void {
    const { tool, target, extra } = describeInvocation(invocationInput);
    const callId = this.nextCallId(tool, invocationInput.traceId);
    this.pending.set(callId, {
      tool,
      target,
      startedAt: Date.now(),
      callId,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    });
    this.send(() => {
      const agentId = this.agentId;
      if (!agentId) return null;
      return buildToolCallEvent(agentId, { tool, target, result: "started" });
    });
  }

  private processObservation(observation: Observation): void {
    // finalResponse / repromptResponse are the agent's answer, not a
    // tool call. An observation with none of the known output keys is
    // not a tool result either — ignore it rather than emitting a
    // decision for a call that never happened.
    if (
      !observation.actionGroupInvocationOutput &&
      !observation.knowledgeBaseLookupOutput &&
      !observation.codeInterpreterInvocationOutput &&
      !observation.agentCollaboratorInvocationOutput
    ) {
      return;
    }
    const { tool, result, success, error } = describeObservation(observation);
    const { record, callId } = this.lookupRecord(tool, observation.traceId);
    const toolName = record?.tool ?? tool;
    const target = record?.target ?? describeToolTarget(toolName, undefined);
    const extra = record?.extra;
    const durationMs = this.durationMs(record);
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
        ...(extra ? { extra } : {}),
      });
    });
  }

  private processFailure(
    failure: NonNullable<Trace["failureTrace"]>,
  ): void {
    const reason = failure.failureReason ?? "step failed";
    const { record, callId } = this.lookupRecord("unknown", failure.traceId);
    if (record) {
      const toolName = record.tool;
      const target = record.target;
      const durationMs = this.durationMs(record);
      this.send(() => {
        const agentId = this.agentId;
        if (!agentId) return null;
        return buildToolDecisionEvent(agentId, {
          functionCallId: callId,
          tool: toolName,
          target,
          result: `error: ${reason}`,
          success: false,
          error: reason,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      });
      return;
    }
    this.send(() => {
      const agentId = this.agentId;
      if (!agentId) return null;
      return buildReportEvent(agentId, {
        type: "anomaly",
        severity: "High",
        message: `Bedrock agent step failed: ${reason}.`,
      });
    });
  }

  private processGuardrail(
    guardrail: NonNullable<Trace["guardrailTrace"]>,
  ): void {
    // The service model enum is INTERVENED | NONE (the user-guide
    // page writes GUARDRAIL_INTERVENED, but the SDK model says
    // INTERVENED — the model is authoritative).
    if (guardrail.action !== "INTERVENED") return;
    this.send(() => {
      const agentId = this.agentId;
      if (!agentId) return null;
      return buildReportEvent(agentId, {
        type: "policy-violation",
        severity: "High",
        message: "Bedrock guardrail intervened on the agent run.",
      });
    });
  }

  /**
   * Yield every stream event unchanged, reporting trace events as a
   * side effect. Telemetry failures never throw; a stream error still
   * propagates to the caller. The final heartbeat is sent when the
   * stream ends (exhaustion, close, or error).
   */
  async *wrapCompletion(
    completion: AsyncIterable<ResponseStream>,
  ): AsyncGenerator<ResponseStream, void, unknown> {
    try {
      for await (const event of completion) {
        this.processEvent(event);
        yield event;
      }
    } finally {
      await this.finish();
    }
  }
}

export type RunBedrockWithAagateOptions = {
  sessionState?: Record<string, unknown>;
  streamingConfigurations?: Record<string, unknown>;
  /** Reuse one tracer across turns of a session. */
  tracer?: AagateBedrockTracer;
  sink?: TelemetrySink;
  onError?: (message: string) => void;
} & Partial<Omit<AagateBedrockTracerConfig, "baseUrl" | "sink" | "onError">>;

/**
 * Invoke a Bedrock agent with AAGATE telemetry, yielding the raw
 * response stream events unchanged.
 *
 * `client` is a `BedrockAgentRuntimeClient` (or any object with a
 * `send` method taking an `InvokeAgentCommand`). The call always
 * passes `enableTrace: true` — without it the trace is not in the
 * stream at all. Collect the answer from `chunk` events exactly as
 * with a bare `send(new InvokeAgentCommand(...))` call; `trace`
 * events are consumed by the tracer as they arrive. Pass your own
 * `tracer` to inspect `tracer.agentId` / `tracer.pending` after the
 * run, or to reuse one tracer across turns of a session. The AWS SDK
 * is lazy-imported here, so importing this module never requires it
 * to be installed.
 */
export async function* runBedrockWithAagate(
  client: BedrockAgentRuntimeClient,
  agentId: string,
  agentAliasId: string,
  sessionId: string,
  inputText: string,
  baseUrl: string,
  options: RunBedrockWithAagateOptions = {},
): AsyncGenerator<ResponseStream, void, unknown> {
  const { InvokeAgentCommand } = await import("@aws-sdk/client-bedrock-agent-runtime");
  const { tracer: providedTracer, sink, onError, ...tracerOptions } = options;
  const tracer =
    providedTracer ??
    new AagateBedrockTracer({
      baseUrl,
      agentId,
      agentAliasId,
      sink,
      onError,
      ...tracerOptions,
    });
  const response = await client.send(
    new InvokeAgentCommand({
      agentId,
      agentAliasId,
      sessionId,
      inputText,
      enableTrace: true,
      ...(options.sessionState
        ? { sessionState: options.sessionState as never }
        : {}),
      ...(options.streamingConfigurations
        ? { streamingConfigurations: options.streamingConfigurations as never }
        : {}),
    }),
  );
  const completion = response.completion;
  if (!completion) {
    await tracer.finish();
    return;
  }
  yield* tracer.wrapCompletion(completion);
}
