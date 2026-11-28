/**
 * AagateTracingProcessor for the OpenAI Agents SDK (TypeScript).
 *
 * Wires AAGATE telemetry into an OpenAI Agents run with zero changes to
 * agent code:
 *
 * - Agent span start  -> register the agent by name (+ configured
 *   model/version), deduped by name; start a synthesized heartbeat while
 *   the run is active. Agent span end -> stop that heartbeat.
 * - Function span start -> `tool.invocation`; end -> `tool.decision`
 *   (error result when the span carries an error).
 * - Handoff span end -> a low-severity report event naming both agents.
 * - Response span end -> hosted-tool calls inside the response
 *   (`web_search_call`, `file_search_call`, `code_interpreter_call`)
 *   reported as tool events, using the item type as the tool name.
 *
 * The platform SDK has no stable agent id, so identity is name +
 * model + version and telemetry is attributed to the agent whose span is
 * on top of the stack when the event fires.
 *
 * Notify-only: every send is wrapped so a failed POST (or a failed
 * registration) can never throw into the run or block a tool call. The
 * `onError` option (default: `console.error`) is the only visible trace.
 *
 * `@openai/agents` is a peer dependency. It is imported as a *type* only
 * at module top level (erased at runtime); the only runtime import is the
 * lazy `await import("@openai/agents")` inside `installAagateTracing`, so
 * importing this module never requires the platform SDK to be installed.
 */

import type { Span, SpanData, Trace, TracingProcessor } from "@openai/agents";
import {
  AagateClient,
  type RegisterInput,
  type RegistrationResult,
  type TelemetryEventInput,
} from "../../../typescript/src/index.ts";
import {
  eventsForSpanEnd,
  eventsForSpanStart,
  heartbeatEvent,
  type SpanDataLike,
  type SpanErrorLike,
} from "./mapping.ts";

/** Where registration and telemetry go. The processor never touches HTTP itself. */
export type TelemetrySink = {
  register(input: RegisterInput): Promise<RegistrationResult>;
  sendTelemetry(agentId: string, event: TelemetryEventInput): Promise<void>;
};

/** Sink backed by a real `AagateClient` + a direct telemetry POST. */
export function createClientSink(client: AagateClient): TelemetrySink {
  return {
    register: (input) => client.register(input),
    sendTelemetry: async (agentId, event) => {
      void agentId; // The event payload already carries the agent id.
      const response = await fetch(`${client.baseUrl}/api/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
      });
      if (!response.ok) {
        throw new Error(`Telemetry POST failed with ${response.status}.`);
      }
    },
  };
}

/** Sink backed by a base URL (builds its own `AagateClient`). */
export function createSink(baseUrl: string): TelemetrySink {
  return createClientSink(new AagateClient({ baseUrl }));
}

export type OpenAiAdapterOptions = {
  /** Fallback agent name when a span arrives outside any agent span. */
  name?: string;
  /** Model recorded at registration. No model is carried on agent spans. */
  model?: string;
  /** Version recorded at registration. */
  version?: string;
  /** Extra capabilities merged with the agent span's tool list. */
  capabilities?: string[];
  /** Synthesized heartbeat cadence while a run is active (default 60,000 ms). */
  heartbeatIntervalMs?: number;
  /** Called with send/registration failures. Default: `console.error`. */
  onError?: (error: unknown) => void;
};

const FALLBACK_NAME = "agent";

export class AagateTracingProcessor implements TracingProcessor {
  private readonly sink: TelemetrySink;
  private readonly options: Required<Omit<OpenAiAdapterOptions, "name" | "capabilities">> & {
    name: string;
    capabilities: string[];
  };
  private readonly agentIds = new Map<string, string>();
  private readonly registering = new Map<string, Promise<string>>();
  private readonly heartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
  /** Agent names whose spans are currently open, innermost last. */
  private readonly agentStack: string[] = [];
  private readonly pending = new Set<Promise<void>>();
  private stopped = false;

  constructor(sink: TelemetrySink, options: OpenAiAdapterOptions = {}) {
    this.sink = sink;
    this.options = {
      name: options.name ?? FALLBACK_NAME,
      model: options.model ?? "unknown",
      version: options.version ?? "unknown",
      capabilities: options.capabilities ?? [],
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 60_000,
      onError:
        options.onError ??
        ((error: unknown) => {
          console.error("[aagate-openai]", error instanceof Error ? error.message : error);
        }),
    };
  }

  /** Agent id for a name that already registered (or is registering). */
  registeredAgentId(name: string): string | undefined {
    return this.agentIds.get(name);
  }

  /** Names currently registered (or registering) with AAGATE. */
  registeredNames(): string[] {
    return [...this.agentIds.keys(), ...this.registering.keys()];
  }

  async onTraceStart(_trace: Trace): Promise<void> {
    // No-op: registration and heartbeats key off agent spans, not traces.
  }

  async onTraceEnd(_trace: Trace): Promise<void> {
    // No-op.
  }

  async onSpanStart(span: Span<SpanData>): Promise<void> {
    const data = span.spanData as unknown as SpanDataLike;
    // Synchronous prefix: the SDK fires span callbacks without awaiting
    // them, so all state changes happen here, before any await.
    if (data.type === "agent") {
      const name = data.name ?? this.options.name;
      this.agentStack.push(name);
      // Fire-and-forget: a registration failure is already reported via
      // onError inside ensureRegistered. Swallow the rejection here so a
      // down dashboard can never surface as an unhandled rejection (which
      // in Node would crash the host process).
      void this.ensureRegistered(name, data).catch(() => undefined);
      this.startHeartbeat(name);
      return;
    }
    if (data.type === "function") {
      const name = this.currentAgentName();
      this.track(
        this.sendSpanEvents(name, (agentId) => eventsForSpanStart(agentId, data)),
      );
      return;
    }
  }

  async onSpanEnd(span: Span<SpanData>): Promise<void> {
    const data = span.spanData as unknown as SpanDataLike;
    const error = span.error as SpanErrorLike;
    // Synchronous prefix (see onSpanStart): pop the stack and stop the
    // heartbeat before any await, so ordering survives interleaving.
    if (data.type === "agent") {
      const name = data.name ?? this.options.name;
      const index = this.agentStack.lastIndexOf(name);
      if (index >= 0) this.agentStack.splice(index, 1);
      this.stopHeartbeat(name);
      return;
    }
    const name = this.currentAgentName();
    this.track(
      this.sendSpanEvents(name, (agentId) => eventsForSpanEnd(agentId, data, error)),
    );
  }

  async shutdown(_timeout?: number): Promise<void> {
    this.stopped = true;
    for (const name of [...this.heartbeatTimers.keys()]) this.stopHeartbeat(name);
    await this.flush();
  }

  async forceFlush(): Promise<void> {
    await this.flush();
  }

  /** Wait until every in-flight send has settled. */
  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  private currentAgentName(): string {
    return this.agentStack[this.agentStack.length - 1] ?? this.options.name;
  }

  /** The agent id for a name, registering first if needed. Never resolves before registration. */
  private agentIdFor(name: string): Promise<string> {
    const existing = this.agentIds.get(name);
    if (existing) return Promise.resolve(existing);
    const inflight = this.registering.get(name);
    if (inflight) return inflight;
    // No agent span ever started for this name (e.g. a hand-dispatched
    // span): register with the configured identity.
    return this.ensureRegistered(name, {});
  }

  private ensureRegistered(name: string, spanData: { tools?: string[] }): Promise<string> {
    const existing = this.agentIds.get(name);
    if (existing) return Promise.resolve(existing);
    const inflight = this.registering.get(name);
    if (inflight) return inflight;
    const promise = this.sink
      .register({
        name,
        model: this.options.model,
        version: this.options.version,
        capabilities: [...this.options.capabilities, ...(spanData.tools ?? [])],
      })
      .then((result) => {
        this.agentIds.set(name, result.agentId);
        this.registering.delete(name);
        return result.agentId;
      })
      .catch((error: unknown) => {
        // Registration is retried on the next event for this agent; the
        // failure is reported, never thrown into the run.
        this.registering.delete(name);
        this.options.onError(error);
        throw error;
      });
    this.registering.set(name, promise);
    return promise;
  }

  private startHeartbeat(name: string): void {
    if (this.stopped || this.heartbeatTimers.has(name)) return;
    const timer = setInterval(() => {
      this.track(this.sendHeartbeat(name));
    }, this.options.heartbeatIntervalMs);
    if (typeof timer === "object" && "unref" in timer) {
      (timer as { unref(): void }).unref();
    }
    this.heartbeatTimers.set(name, timer);
  }

  private stopHeartbeat(name: string): void {
    const timer = this.heartbeatTimers.get(name);
    if (timer) {
      clearInterval(timer);
      this.heartbeatTimers.delete(name);
    }
  }

  private async sendHeartbeat(name: string): Promise<void> {
    try {
      const agentId = await this.agentIdFor(name);
      await this.sink.sendTelemetry(agentId, heartbeatEvent(agentId));
    } catch (error) {
      this.options.onError(error);
    }
  }

  private async sendSpanEvents(
    name: string,
    build: (agentId: string) => TelemetryEventInput[],
  ): Promise<void> {
    // Probe first with a throwaway id: spans that produce no events
    // (turn/task/generation spans, response spans with no hosted-tool
    // items) must not trigger a registration for the fallback agent.
    if (build("__probe__").length === 0) return;
    try {
      const agentId = await this.agentIdFor(name);
      const events = build(agentId);
      for (const event of events) {
        await this.sink.sendTelemetry(agentId, event);
      }
    } catch (error) {
      this.options.onError(error);
    }
  }

  private track(promise: Promise<void>): void {
    const tracked = promise.catch((error: unknown) => {
      this.options.onError(error);
    });
    this.pending.add(tracked);
    void tracked.finally(() => {
      this.pending.delete(tracked);
    });
  }
}

/**
 * Create the processor and register it with the OpenAI Agents SDK's
 * global trace provider. The SDK is imported lazily, so this is the only
 * function that requires `@openai/agents` to be installed.
 */
export async function installAagateTracing(
  sink: TelemetrySink,
  options?: OpenAiAdapterOptions,
): Promise<AagateTracingProcessor> {
  const { addTraceProcessor } = await import("@openai/agents");
  const processor = new AagateTracingProcessor(sink, options);
  addTraceProcessor(processor);
  return processor;
}

/** `installAagateTracing` backed by a real `AagateClient`. */
export async function installAagateTracingForClient(
  client: AagateClient,
  options?: OpenAiAdapterOptions,
): Promise<AagateTracingProcessor> {
  return installAagateTracing(createClientSink(client), options);
}
