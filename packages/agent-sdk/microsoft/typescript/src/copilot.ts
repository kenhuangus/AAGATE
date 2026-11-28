/**
 * AAGATE poller for Copilot Studio telemetry via Application Insights (TypeScript).
 *
 * Copilot Studio has NO code hook and NO real-time event stream. Its
 * telemetry lands in Application Insights (per-agent, Settings →
 * Advanced → connection string) as `customEvents` rows — topic fired,
 * tool/action executed, orchestration steps, errors — queryable with
 * KQL, typically minutes after the conversation. A second, coarser
 * export exists at environment level: it is PREVIEW, works only with
 * Managed Environments, availability varies by rollout, and new
 * export settings can take up to 24 hours before telemetry starts
 * appearing.
 *
 * This poller therefore reports Copilot Studio activity LATE, by
 * design, and says so in every event it emits: each pair carries the
 * row's own `sourceTimestamp` and the `ingestLagMs` (now minus the row
 * timestamp), so the delay is visible in AAGATE instead of hidden.
 * Default poll interval is 5 minutes with a 1-hour lookback overlap;
 * dedupe (by conversation + tool + timestamp) makes the overlap safe.
 *
 *   App Insights customEvents row -> tool.invocation + tool.decision
 *                                    as one post-hoc pair, joined by
 *                                    a synthetic call id
 *
 * Both events of the pair are emitted together because the row arrives
 * after the call already finished — there is no live start/end to
 * observe. `tool.decision` carries `success` from the row.
 *
 * Row shape and the default KQL are a STARTING POINT, flagged
 * UNVERIFIED below: the exact Copilot Studio custom-event names and
 * `customDimensions` keys for a tool call were NOT confirmed against
 * a live agent (no Microsoft 365 / Power Platform account was
 * available). What IS verified: the transport (the Log Analytics
 * REST query API), the `customEvents` table with `timestamp` / `name`
 * / `customDimensions` columns, and that conversation rows carry a
 * conversation id in `customDimensions`. The mapper reads the tool
 * name, conversation id, target and outcome from a priority list of
 * fields and falls back gracefully — adapt `kql` and
 * `rowToToolCall` to the event names your agent actually emits, and
 * treat the first run as a calibration run.
 *
 * What this module does NOT do: Dataverse. Copilot Studio also writes
 * conversation transcripts to the Dataverse `conversationtranscript`
 * table (30-day retention), but no transcript JSON schema was verified
 * against a live environment, so no Dataverse parser is shipped here
 * rather than a guessed one. The App Insights path above is the
 * supported Copilot Studio surface for this adapter.
 *
 * The poller talks to the Log Analytics REST query API over plain
 * `fetch` (`POST {queryBaseUrl}/workspaces/{workspaceId}/query`),
 * so no Azure SDK is required; the caller supplies the bearer token
 * (for example from `@azure/identity`'s `DefaultAzureCredential`,
 * an optional peer dependency used only by the quickstart).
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
} from "./common.ts";

export type { TelemetryEventInput };

/** Pinned SDK version (Python `azure-monitor-query`; the REST API here is the same service). */
export const AZURE_MONITOR_QUERY_VERSION = "2.0.0";

/** The lag to document: agent-level App Insights telemetry is near real-time (minutes); environment-level export is preview and can take up to 24h. */
export const DOCUMENTED_LAG =
  "Agent-level Application Insights telemetry: minutes. " +
  "Environment-level export (preview, Managed Environments only): up to 24h.";

/** Default KQL for Copilot Studio rows in `customEvents`. UNVERIFIED (see the module docstring): the event-name filter is deliberately broad. */
export function defaultKql(lookbackHours = 1): string {
  return (
    "customEvents\n" +
    `| where timestamp > ago(${lookbackHours}h)\n` +
    "| where isnotempty(tostring(customDimensions.conversationId))\n" +
    "| project timestamp, name, customDimensions\n" +
    "| order by timestamp asc"
  );
}

/** Pure: a Log Analytics query response as a list of row dicts. */
export function parseLogsResponse(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  }
  if (payload && typeof payload === "object") {
    const tables = (payload as Record<string, unknown>).tables;
    if (Array.isArray(tables) && tables.length > 0) {
      const table = tables[0] as Record<string, unknown>;
      const columns = Array.isArray(table.columns)
        ? (table.columns as Record<string, unknown>[]).map((col) =>
            typeof col.name === "string" ? col.name : "",
          )
        : [];
      const rows = Array.isArray(table.rows) ? (table.rows as unknown[][]) : [];
      return rows.map((values) => {
        const row: Record<string, unknown> = {};
        columns.forEach((name, index) => {
          if (name !== "") row[name] = values[index];
        });
        return row;
      });
    }
  }
  return [];
}

function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

function firstBool(record: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
    if (typeof value === "string" && value.trim().toLowerCase() === "true") return true;
    if (typeof value === "string" && value.trim().toLowerCase() === "false") return false;
  }
  return undefined;
}

export type CopilotToolCall = {
  conversationId: string;
  tool: string;
  target: string;
  result: string;
  success: boolean;
  sourceTimestamp: string;
  /** Stable dedupe key: conversation + tool + source timestamp. */
  dedupeKey: string;
};

/**
 * Pure: one App Insights row -> one tool call, or `undefined` when
 * the row carries no usable tool identity.
 *
 * Pass `eventNameAsTool: true` only if your agent's App Insights
 * events are named after the tool they record (then the event `name`
 * is used as the tool name); with the default `false`, lifecycle
 * rows such as `SessionStart` are skipped instead of being
 * misreported as tool calls.
 */
export function rowToToolCall(
  row: Record<string, unknown>,
  eventNameAsTool = false,
): CopilotToolCall | undefined {
  const dimensions =
    row.customDimensions && typeof row.customDimensions === "object" && !Array.isArray(row.customDimensions)
      ? (row.customDimensions as Record<string, unknown>)
      : {};
  const conversationId = firstString(dimensions, ["conversationId", "conversation_id", "ConversationId"]);
  if (!conversationId) return undefined;
  let tool = firstString(dimensions, ["toolName", "tool_name", "actionName", "action_name", "tool", "action"]);
  if (!tool && eventNameAsTool) tool = firstString(row, ["name"]);
  if (!tool) return undefined;
  const target =
    firstString(dimensions, ["target", "url", "connector", "flowName", "topicName", "topic"]) ?? tool;
  const result = firstString(dimensions, ["result", "output", "outcome", "response"]) ?? "ok";
  let success = firstBool(dimensions, ["success", "succeeded", "isSuccess"]);
  if (success === undefined) success = firstBool(row, ["success"]) !== false;
  const sourceTimestamp = typeof row.timestamp === "string" ? row.timestamp : "";
  return {
    conversationId,
    tool,
    target: target.length > 200 ? `${target.slice(0, 200)}…` : target,
    result: result.length > 200 ? `${result.slice(0, 200)}…` : result,
    success: Boolean(success),
    sourceTimestamp,
    dedupeKey: `${conversationId}|${tool}|${sourceTimestamp}`,
  };
}

/** What the poller needs from a client: register + post a raw event. */
export type TelemetrySink = {
  register(input: RegisterInput): Promise<RegistrationResult>;
  sendTelemetryEvent(event: TelemetryEventInput): Promise<void>;
};

export type LogAnalyticsQueryFn = (
  query: string,
  timespanSeconds: number,
) => Promise<Record<string, unknown>[]>;

export type CreateLogAnalyticsQueryFnConfig = {
  workspaceId: string;
  /** Supplies a fresh bearer token per query. */
  getToken: () => Promise<string>;
  /** Default `https://api.loganalytics.io/v1`. Override for tests. */
  queryBaseUrl?: string;
  timeoutMs?: number;
  /** Injectable fetch, for tests. Defaults to the global fetch. */
  fetchFn?: typeof fetch;
};

/** Build a query function over the Log Analytics REST query API. */
export function createLogAnalyticsQueryFn(config: CreateLogAnalyticsQueryFnConfig): LogAnalyticsQueryFn {
  const fetchFn = config.fetchFn ?? fetch;
  const baseUrl = (config.queryBaseUrl ?? "https://api.loganalytics.io/v1").replace(/\/+$/, "");
  return async (query: string, timespanSeconds: number) => {
    const token = await config.getToken();
    const url = `${baseUrl}/workspaces/${config.workspaceId}/query`;
    const controller = new AbortController();
    const timer = config.timeoutMs ? setTimeout(() => controller.abort(), config.timeoutMs) : undefined;
    try {
      const response = await fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, timespan: `PT${Math.round(timespanSeconds)}S` }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`Log Analytics query failed with ${response.status}: ${text.slice(0, 500)}`);
      }
      return parseLogsResponse(await response.json());
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export type CopilotPollerConfig = {
  /** Base URL of the AAGATE dashboard, e.g. "http://localhost:9002". */
  baseUrl: string;
  queryFn: LogAnalyticsQueryFn;
  workspaceId: string;
  name?: string;
  model?: string;
  version?: string;
  capabilities?: string[];
  kql?: string;
  lookbackHours?: number;
  pollIntervalMs?: number;
  eventNameAsTool?: boolean;
  sink?: TelemetrySink;
  onError?: (message: string) => void;
};

function shortHashHex(text: string): string {
  // Deterministic FNV-1a hash for the synthetic call id. No crypto
  // import needed (the id only has to be stable within one process).
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Poll Copilot Studio rows from Application Insights into AAGATE. */
export class CopilotPoller {
  private readonly sink: TelemetrySink;
  private readonly config: CopilotPollerConfig;
  private readonly onError: (message: string) => void;
  private agentId?: string;
  private registered = false;
  private readonly seenKeys = new Set<string>();
  private lastPollEnd?: Date;

  constructor(config: CopilotPollerConfig) {
    this.config = config;
    this.sink = config.sink ?? new AagateClient({ baseUrl: config.baseUrl });
    this.onError = config.onError ?? ((message) => console.error(message));
  }

  private async ensureRegistered(): Promise<void> {
    if (this.registered) return;
    this.registered = true;
    try {
      const result = await this.sink.register({
        name: this.config.name ?? "Copilot Studio Agent",
        model: this.config.model ?? "copilot-studio",
        version: this.config.version ?? `azure-monitor-query-${AZURE_MONITOR_QUERY_VERSION}`,
        capabilities: this.config.capabilities ?? ["copilot-studio"],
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

  /** Run one KQL query and report any new tool calls. Never throws. */
  async pollOnce(): Promise<{ newCalls: number; skippedRows: number }> {
    const end = new Date();
    const lookbackHours = this.config.lookbackHours ?? 1;
    const start = this.lastPollEnd ?? new Date(end.getTime() - lookbackHours * 3600_000);
    const timespanSeconds = Math.max(1, Math.round((end.getTime() - start.getTime()) / 1000));
    let rows: Record<string, unknown>[];
    try {
      rows = await this.config.queryFn(this.config.kql ?? defaultKql(lookbackHours), timespanSeconds);
    } catch (err) {
      this.onError(`AAGATE: App Insights query failed: ${err instanceof Error ? err.message : err}`);
      return { newCalls: 0, skippedRows: 0 };
    }
    this.lastPollEnd = end;
    let newCalls = 0;
    let skippedRows = 0;
    for (const row of rows) {
      const call = rowToToolCall(row, this.config.eventNameAsTool ?? false);
      if (!call) {
        skippedRows += 1;
        continue;
      }
      if (this.seenKeys.has(call.dedupeKey)) {
        skippedRows += 1;
        continue;
      }
      this.seenKeys.add(call.dedupeKey);
      await this.ensureRegistered();
      if (!this.agentId) continue;
      newCalls += 1;
      await this.reportPair(call);
    }
    return { newCalls, skippedRows };
  }

  private async reportPair(call: CopilotToolCall): Promise<void> {
    if (!this.agentId) return;
    const agentId = this.agentId;
    const callId = `copilot-${shortHashHex(call.dedupeKey)}`;
    const sourceEpoch = call.sourceTimestamp !== "" ? Date.parse(call.sourceTimestamp) : Number.NaN;
    const lagMs = Number.isNaN(sourceEpoch) ? undefined : Math.max(0, Date.now() - sourceEpoch);
    const extra: Record<string, unknown> = {
      source: "copilot-studio-app-insights",
      conversationId: call.conversationId,
      sourceTimestamp: call.sourceTimestamp,
      ingestLagMs: lagMs,
      function_call_id: callId,
    };
    const invocation = buildToolInvocationEvent(agentId, call.tool, call.target, callId);
    Object.assign(invocation.payload, extra);
    await this.send(invocation);
    await this.send(
      buildToolDecisionEvent(agentId, {
        functionCallId: callId,
        tool: call.tool,
        target: call.target,
        result: call.success ? call.result : `error: ${call.result}`,
        success: call.success,
        error: call.success ? undefined : call.result,
        extra,
      }),
    );
  }

  /**
   * Poll forever (until the returned stop function is called) at
   * `pollIntervalMs` (default 5 minutes). Sends a "Run active."
   * heartbeat each iteration and a final "Run finished." heartbeat on
   * exit. The interval and the lag in {@link DOCUMENTED_LAG} are the
   * point of this poller: Copilot Studio telemetry is delayed by
   * minutes (App Insights) to 24h (environment export), never
   * real-time.
   */
  pollLoop(): () => void {
    const intervalMs = this.config.pollIntervalMs ?? 300_000;
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped) return;
      this.pollOnce()
        .then(() => this.sendHeartbeat("Run active."))
        .catch((err) => this.onError(`AAGATE: poll loop failed: ${err instanceof Error ? err.message : err}`));
    }, intervalMs);
    if (typeof timer === "object" && "unref" in timer) {
      (timer as { unref(): void }).unref();
    }
    return () => {
      stopped = true;
      clearInterval(timer);
      void this.sendHeartbeat("Run finished.");
    };
  }
}
