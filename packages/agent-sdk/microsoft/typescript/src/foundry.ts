/**
 * AAGATE poller for Azure AI Agent Service (Foundry) run steps (TypeScript).
 *
 * Maps a Foundry agent run onto AAGATE telemetry by polling the
 * run-steps endpoint and reporting each tool call in the steps:
 *
 *   first sight of a tool call in a step -> tool.invocation, keyed by
 *                                          the tool call id
 *   step reaches a terminal status      -> tool.decision, joined to
 *                                          the invocation by that id
 *   run reaches a terminal status       -> final "Run finished."
 *                                          agent.heartbeat
 *
 * The poller talks to the documented REST endpoint over plain `fetch`,
 * not the streaming SSE feed and not the `@azure/ai-projects` JS SDK:
 *
 *   GET {endpoint}/threads/{thread_id}/runs/{run_id}/steps?api-version=v1
 *
 * The SSE tool-call event names for the Foundry Agents API were NOT
 * verifiable without a live account, so this adapter does not guess
 * them. The JS SDK is also avoided: its `listRunSteps` has a reported
 * bug raising `Unknown run step type: tool_calls` on runs that use
 * Azure functions, and the 1.x `AgentsClient` no longer exposes `runs`
 * / `run_steps` at all. Polling is post-hoc (a tool call is reported
 * when its step is first seen, which can be seconds after the call).
 *
 * Step and tool-call shapes are pinned to `azure-ai-agents==1.2.0b6`
 * (verified 2026-11-28: recorded run-step JSON parses through the
 * installed Python `RunStep` model). The poller works on raw dicts,
 * so the pure parsing functions are tested without any Azure SDK
 * installed. `@azure/identity` is an optional peer dependency, used
 * only by the quickstart to mint a token; the poller itself takes any
 * `getToken: () => Promise<string>`.
 *
 * NOTE (UNVERIFIED): the Entra token scope for the Foundry Agents
 * data plane has not been confirmed against a live project — the
 * quickstart uses `https://ai.azure.com/.default` as its starting
 * point; if the service rejects it, the scope is the first thing to
 * check.
 *
 * The poller is notify-only: a fetch failure is logged and yields
 * zero counts, never a throw into the caller's run loop. Polling is
 * idempotent: a tool call id seen in an earlier poll is never
 * reported twice, and a step that is still `in_progress` yields an
 * invocation now and its decision on a later poll.
 */

import {
  AagateClient,
  buildHeartbeatEvent,
  type RegisterInput,
  type RegistrationResult,
  type TelemetryEventInput,
} from "../../../typescript/src/index.ts";
import {
  buildToolDecisionEvent,
  buildToolInvocationEvent,
  describeToolTarget,
  summarizeResult,
} from "./common.ts";

export type { TelemetryEventInput };

/** Pinned SDK version. Step/tool-call shapes are verified against it. */
export const AZURE_AI_AGENTS_VERSION = "1.2.0b6";

/** Step statuses that end a step (and therefore produce a decision). */
export const TERMINAL_STEP_STATUSES = ["completed", "failed", "cancelled", "expired"] as const;

/** Run statuses that end a run. */
export const TERMINAL_RUN_STATUSES = ["completed", "failed", "cancelled", "expired"] as const;

export type RunStep = Record<string, unknown>;
export type RunStepToolCall = Record<string, unknown>;

/** What the poller needs from a client: register + post a raw event. */
export type TelemetrySink = {
  register(input: RegisterInput): Promise<RegistrationResult>;
  sendTelemetryEvent(event: TelemetryEventInput): Promise<void>;
};

/** Pure: the `data` list of a list-run-steps response. */
export function parseRunStepsResponse(payload: unknown): RunStep[] {
  if (Array.isArray(payload)) {
    return payload.filter((step): step is RunStep => typeof step === "object" && step !== null);
  }
  if (payload && typeof payload === "object") {
    const data = (payload as Record<string, unknown>).data;
    if (Array.isArray(data)) {
      return data.filter((step): step is RunStep => typeof step === "object" && step !== null);
    }
  }
  return [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseJsonArguments(args: unknown): Record<string, unknown> {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return args as Record<string, unknown>;
  }
  if (typeof args === "string" && args.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(args);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return {};
}

export type StepToolCallDescription = {
  tool: string;
  target: string;
  result: string;
};

/**
 * Pure: `{tool, target, result}` for one step tool call.
 *
 * Note: the function result is NOT in the step payload in this SDK
 * version (`RunStepFunctionToolCallDetails` carries only `name` and
 * `arguments`), so a function decision's `result` is `"ok"` unless
 * the step failed. Azure-function calls DO carry an output. Unknown
 * tool types are reported under their own type name rather than
 * dropped.
 */
export function describeStepToolCall(toolCall: RunStepToolCall): StepToolCallDescription {
  const callType = typeof toolCall.type === "string" ? toolCall.type : "unknown";
  if (callType === "function") {
    const fn = asRecord(toolCall.function);
    const name = typeof fn.name === "string" && fn.name !== "" ? fn.name : "unknown";
    return {
      tool: name,
      target: describeToolTarget(name, parseJsonArguments(fn.arguments)),
      result: summarizeResult(fn.output),
    };
  }
  if (callType === "azure_function") {
    const details = asRecord(toolCall.azure_function);
    const name = typeof details.name === "string" && details.name !== "" ? details.name : "unknown";
    return {
      tool: `azure_function.${name}`,
      target: describeToolTarget(name, parseJsonArguments(details.arguments)),
      result: summarizeResult(details.output),
    };
  }
  if (callType === "mcp") {
    const name = typeof toolCall.name === "string" && toolCall.name !== "" ? toolCall.name : "unknown";
    const server = typeof toolCall.server_label === "string" ? toolCall.server_label.trim() : "";
    const tool = server !== "" ? `mcp.${server}.${name}` : `mcp.${name}`;
    return {
      tool,
      target: describeToolTarget(tool, parseJsonArguments(toolCall.arguments)),
      result: summarizeResult(toolCall.output),
    };
  }
  if (callType === "code_interpreter") {
    const details = asRecord(toolCall.code_interpreter);
    const input = typeof details.input === "string" ? details.input : "";
    const target = input !== "" ? (input.length > 120 ? `${input.slice(0, 120)}…` : input) : "code_interpreter";
    const outputs = asList(details.outputs);
    const logs = outputs
      .map((output) => asRecord(output))
      .filter((output) => output.type === "logs")
      .map((output) => String(output.logs ?? ""))
      .join(" ");
    return { tool: "code_interpreter", target, result: summarizeResult(logs !== "" ? logs : outputs) };
  }
  if (callType === "file_search") {
    const details = asRecord(toolCall.file_search);
    const results = asList(details.results);
    const first = asRecord(results[0]);
    const fileName = typeof first.file_name === "string" ? first.file_name : "";
    return {
      tool: "file_search",
      target: fileName !== "" ? fileName : "file_search",
      result: summarizeResult(`${results.length} result(s)`),
    };
  }
  if (callType === "bing_grounding") {
    const details = asRecord(toolCall.bing_grounding);
    const requestUrl =
      typeof details.requesturl === "string"
        ? details.requesturl
        : typeof details.request_url === "string"
          ? details.request_url
          : "";
    return {
      tool: "bing_grounding",
      target: requestUrl !== "" ? requestUrl : "bing_grounding",
      result: summarizeResult(details.response ?? details),
    };
  }
  // Azure AI Search, SharePoint, Fabric, OpenAPI, Deep Research,
  // browser automation, computer-use, and anything else: report under
  // the type name with whatever identifying fields the envelope has.
  const name = typeof toolCall.name === "string" && toolCall.name !== "" ? toolCall.name : callType;
  const tool = name === callType ? callType : `${callType}.${name}`;
  return { tool, target: describeToolTarget(tool, toolCall), result: summarizeResult(toolCall.output) };
}

export type RestFetcherConfig = {
  /** Foundry project endpoint, e.g. `https://<ai-services>.services.ai.azure.com/api/projects/<project>`. */
  endpoint: string;
  /** Supplies a fresh bearer token per request. */
  getToken: () => Promise<string>;
  apiVersion?: string;
  timeoutMs?: number;
  /** Injectable fetch, for tests. Defaults to the global fetch. */
  fetchFn?: typeof fetch;
};

/** A `fetch`-based client for the Foundry Agents REST endpoints. */
export function createRestFetcher(config: RestFetcherConfig): {
  listSteps: (threadId: string, runId: string) => Promise<RunStep[]>;
  getRun: (threadId: string, runId: string) => Promise<Record<string, unknown>>;
} {
  const fetchFn = config.fetchFn ?? fetch;
  const apiVersion = config.apiVersion ?? "v1";

  async function getJson(path: string): Promise<Record<string, unknown>> {
    const url = `${config.endpoint.replace(/\/+$/, "")}${path}?api-version=${apiVersion}`;
    const token = await config.getToken();
    const controller = new AbortController();
    const timer = config.timeoutMs ? setTimeout(() => controller.abort(), config.timeoutMs) : undefined;
    try {
      const response = await fetchFn(url, {
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Foundry request failed with ${response.status}: ${text.slice(0, 500)}`);
      }
      return (await response.json()) as Record<string, unknown>;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    listSteps: async (threadId: string, runId: string) =>
      parseRunStepsResponse(await getJson(`/threads/${threadId}/runs/${runId}/steps`)),
    getRun: async (threadId: string, runId: string) =>
      asRecord(await getJson(`/threads/${threadId}/runs/${runId}`)),
  };
}

export type FoundryPollerConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". */
  baseUrl: string;
  stepsFetcher: (threadId: string, runId: string) => Promise<RunStep[]>;
  runFetcher?: (threadId: string, runId: string) => Promise<Record<string, unknown>>;
  name?: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  sink?: TelemetrySink;
  onError?: (message: string) => void;
};

type CallRecord = {
  tool: string;
  target: string;
  stepId: string;
  startedAt: number;
  decided: boolean;
  invocationSent: boolean;
};

function stepDurationMs(step: RunStep): number | undefined {
  const created = step.created_at;
  const finished = step.completed_at ?? step.failed_at ?? step.cancelled_at;
  if (typeof created === "number" && typeof finished === "number") {
    return Math.max(0, Math.floor((finished - created) * 1000));
  }
  return undefined;
}

/** Poll Foundry run steps into AAGATE telemetry. */
export class FoundryPoller {
  private readonly sink: TelemetrySink;
  private readonly config: FoundryPollerConfig;
  private readonly onError: (message: string) => void;
  private agentId?: string;
  private registered = false;
  private registerName = "";
  private readonly seen = new Map<string, CallRecord>();

  constructor(config: FoundryPollerConfig) {
    this.config = config;
    this.sink = config.sink ?? new AagateClient({ baseUrl: config.baseUrl });
    this.onError = config.onError ?? ((message) => console.error(message));
  }

  private async ensureRegistered(agentName?: string): Promise<void> {
    if (this.registered) return;
    this.registered = true;
    this.registerName = agentName ?? this.config.name ?? "Foundry Agent";
    try {
      const result = await this.sink.register({
        name: this.registerName,
        model: this.config.model ?? "unknown",
        version: this.config.version ?? `azure-ai-agents-${AZURE_AI_AGENTS_VERSION}`,
        capabilities: this.config.capabilities ?? ["azure-ai-agent-service"],
      });
      this.agentId = result.agentId;
      await this.sendHeartbeat("Run started.");
    } catch (err) {
      this.onError(`AAGATE: registration failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async sendHeartbeat(message: string): Promise<void> {
    if (!this.agentId) return;
    try {
      await this.sink.sendTelemetryEvent(buildHeartbeatEvent(this.agentId, message));
    } catch (err) {
      this.onError(`AAGATE: heartbeat failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async send(event: TelemetryEventInput | undefined): Promise<void> {
    if (!event || !this.agentId) return;
    try {
      await this.sink.sendTelemetryEvent(event);
    } catch (err) {
      this.onError(`AAGATE: telemetry send failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Fetch one run's steps and report any new tool activity. Never throws. */
  async pollRun(
    threadId: string,
    runId: string,
  ): Promise<{ newInvocations: number; newDecisions: number; inProgressSteps: number }> {
    let steps: RunStep[];
    try {
      steps = await this.config.stepsFetcher(threadId, runId);
    } catch (err) {
      this.onError(`AAGATE: run-steps fetch failed: ${err instanceof Error ? err.message : err}`);
      return { newInvocations: 0, newDecisions: 0, inProgressSteps: 0 };
    }
    let newInvocations = 0;
    let newDecisions = 0;
    let inProgressSteps = 0;
    for (const step of steps) {
      const stepId = typeof step.id === "string" ? step.id : "";
      const stepType = typeof step.type === "string" ? step.type : "";
      const status = typeof step.status === "string" ? step.status : "";
      if (status === "in_progress") inProgressSteps += 1;
      if (stepType !== "tool_calls") continue;
      const agentId = step.agent_id ?? step.assistant_id;
      await this.ensureRegistered(typeof agentId === "string" ? agentId : undefined);
      if (!this.agentId) continue;
      const agentIdNow = this.agentId;
      const toolCalls = asList(asRecord(step.step_details).tool_calls);
      for (const rawCall of toolCalls) {
        if (!rawCall || typeof rawCall !== "object") continue;
        const toolCall = rawCall as RunStepToolCall;
        const callId = typeof toolCall.id === "string" ? toolCall.id : "";
        if (callId === "") continue;
        const { tool, target, result } = describeStepToolCall(toolCall);
        let record = this.seen.get(callId);
        if (!record) {
          record = {
            tool,
            target,
            stepId,
            startedAt: Date.now(),
            decided: false,
            invocationSent: false,
          };
          this.seen.set(callId, record);
        }
        if (!record.invocationSent) {
          record.invocationSent = true;
          newInvocations += 1;
          await this.send(buildToolInvocationEvent(agentIdNow, tool, target, callId));
        }
        if ((TERMINAL_STEP_STATUSES as readonly string[]).includes(status) && !record.decided) {
          record.decided = true;
          newDecisions += 1;
          const success = status === "completed";
          const lastError = asRecord(step.last_error);
          const errorText =
            !success && typeof lastError.message === "string" && lastError.message !== ""
              ? lastError.message
              : !success
                ? `step ${status}`
                : undefined;
          await this.send(
            buildToolDecisionEvent(agentIdNow, {
              functionCallId: callId,
              tool,
              target,
              result: success ? result : `error: ${errorText ?? result}`,
              success,
              error: errorText,
              durationMs: stepDurationMs(step),
              extra: { run_step_id: stepId, run_step_status: status },
            }),
          );
        }
      }
    }
    return { newInvocations, newDecisions, inProgressSteps };
  }

  /**
   * Poll until the run reaches a terminal status. Returns the terminal
   * run status, or `"timeout"`. Sends a "Run active." heartbeat every
   * `heartbeatIntervalMs` while polling, then a final "Run finished."
   * heartbeat. Requires `runFetcher`; without one, polls once and
   * returns `"unknown"`.
   */
  async pollUntilTerminal(
    threadId: string,
    runId: string,
    intervalMs = 5000,
    timeoutMs = 600_000,
    heartbeatIntervalMs = 60_000,
  ): Promise<string> {
    if (!this.config.runFetcher) {
      await this.pollRun(threadId, runId);
      return "unknown";
    }
    const deadline = Date.now() + timeoutMs;
    let lastHeartbeat = 0;
    let status = "unknown";
    while (true) {
      await this.pollRun(threadId, runId);
      const now = Date.now();
      if (this.agentId && now - lastHeartbeat >= heartbeatIntervalMs) {
        lastHeartbeat = now;
        await this.sendHeartbeat("Run active.");
      }
      let run: Record<string, unknown> = {};
      try {
        run = await this.config.runFetcher(threadId, runId);
      } catch (err) {
        this.onError(`AAGATE: run fetch failed: ${err instanceof Error ? err.message : err}`);
      }
      status = typeof run.status === "string" ? run.status : "";
      if ((TERMINAL_RUN_STATUSES as readonly string[]).includes(status)) break;
      if (Date.now() >= deadline) {
        status = "timeout";
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
    }
    await this.sendHeartbeat("Run finished.");
    return status;
  }
}
