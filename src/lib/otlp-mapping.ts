/**
 * Pure OTLP/JSON -> AAGATE telemetry mapping for the OTLP receiver
 * (POST /api/otel/v1/traces).
 *
 * No network, no store access: these functions take a parsed JSON body
 * (the protobuf JSON encoding of ExportTraceServiceRequest) and return
 * per-resource ingest plans. The route resolves agent ids (registration
 * + dedupe by name) and publishes the events.
 *
 * Mapping contract (also documented in src/app/api/otel/v1/traces/README.md):
 *
 * - One resource (service.name) = one agent. Identity is name + version,
 *   deduped by name, the same rule the OpenAI/Anthropic adapters use.
 * - Every span maps to two events: span start -> tool.invocation,
 *   span end -> tool.decision. A span status of ERROR makes the decision
 *   a failed one (result "error: ...", level ERROR).
 * - One agent.heartbeat is synthesized per resource per export while the
 *   trace is active (at least one accepted span).
 * - Unknown fields, span kinds, and attributes are ignored, never rejected.
 *   A span that cannot be mapped (no name, unparseable shape) is skipped
 *   and counted; it never breaks ingestion of the rest of the batch.
 */

export type OtlpAnyValue = {
  stringValue?: string;
  intValue?: string | number;
  boolValue?: boolean;
  doubleValue?: number | string;
  bytesValue?: string;
  arrayValue?: { values?: OtlpAnyValue[] };
  kvlistValue?: { values?: OtlpKeyValue[] };
};

export type OtlpKeyValue = {
  key?: unknown;
  value?: OtlpAnyValue;
};

export type OtlpSpanStatus = {
  code?: number | string;
  message?: string;
};

export type OtlpSpan = {
  traceId?: unknown;
  spanId?: unknown;
  name?: unknown;
  kind?: number | string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: unknown;
  status?: OtlpSpanStatus;
};

export type OtlpScopeSpans = {
  scope?: { name?: unknown; version?: unknown };
  spans?: unknown;
};

export type OtlpResourceSpans = {
  resource?: { attributes?: unknown };
  scopeSpans?: unknown;
};

export type AgentIdentity = {
  /** service.name, or the scope name, or "unknown-service". */
  name: string;
  /** service.version, or the scope version, or "unknown". */
  version: string;
  /** gen_ai.request.model on the resource, or "unknown". */
  model: string;
  /** service.instance.id, when present. */
  instanceId?: string;
};

export type ParsedSpan = {
  traceId?: string;
  spanId?: string;
  tool: string;
  target: string;
  arguments: string;
  result: string;
  isError: boolean;
  startIso: string;
  endIso: string;
};

export type ParsedResource = {
  identity: AgentIdentity;
  spans: ParsedSpan[];
};

export type ParsedExport = {
  resources: ParsedResource[];
  acceptedSpans: number;
  rejectedSpans: number;
};

/** The most text kept from a span attribute in one telemetry field. */
export const MAX_FIELD_CHARS = 1000;

/** Span attribute keys read for the tool name, in priority order. */
export const TOOL_NAME_KEYS = ["gen_ai.tool.name", "tool.name", "mcp.tool.name"] as const;

/** Span attribute keys read for the tool target, in priority order. */
export const TOOL_TARGET_KEYS = [
  "tool.target",
  "gen_ai.tool.call.id",
  "http.url",
  "db.name",
] as const;

/** Span attribute keys read for the tool arguments, in priority order. */
export const TOOL_ARGUMENTS_KEYS = [
  "gen_ai.tool.call.arguments",
  "tool.arguments",
  "tool.parameters",
  "tool.args",
] as const;

/** Span attribute keys read for the tool result, in priority order. */
export const TOOL_RESULT_KEYS = [
  "gen_ai.tool.call.result",
  "tool.result",
  "tool.output",
  "tool.response",
] as const;

export function truncate(value: string, max = MAX_FIELD_CHARS): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}… (truncated)`;
}

export function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agent";
}

/** Deterministic agent id for an OTLP service name. Dedupe is by name. */
export function buildOtlpAgentId(name: string): string {
  return `otel-${slugify(name)}`;
}

/** Convert a protobuf-JSON AnyValue to a plain JS value. Unknown shapes -> undefined. */
export function anyValueToJson(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.stringValue === "string") return v.stringValue;
  if (typeof v.boolValue === "boolean") return v.boolValue;
  if (typeof v.intValue === "string" || typeof v.intValue === "number") {
    const n = Number(v.intValue);
    return Number.isSafeInteger(n) ? n : v.intValue;
  }
  if (typeof v.doubleValue === "string" || typeof v.doubleValue === "number") {
    return Number(v.doubleValue);
  }
  if (typeof v.bytesValue === "string") return v.bytesValue;
  if (v.arrayValue && typeof v.arrayValue === "object") {
    const values = (v.arrayValue as { values?: unknown }).values;
    if (Array.isArray(values)) return values.map((item) => anyValueToJson(item));
    return [];
  }
  if (v.kvlistValue && typeof v.kvlistValue === "object") {
    const values = (v.kvlistValue as { values?: unknown }).values;
    if (Array.isArray(values)) {
      const out: Record<string, unknown> = {};
      for (const entry of values) {
        if (entry && typeof entry === "object") {
          const kv = entry as { key?: unknown; value?: unknown };
          if (typeof kv.key === "string") out[kv.key] = anyValueToJson(kv.value);
        }
      }
      return out;
    }
    return {};
  }
  return undefined;
}

/** Attribute list -> key/value map. Non-array input and bad entries are ignored. */
export function attributesToMap(attributes: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (!Array.isArray(attributes)) return map;
  for (const entry of attributes) {
    if (!entry || typeof entry !== "object") continue;
    const kv = entry as OtlpKeyValue;
    if (typeof kv.key !== "string" || !kv.key) continue;
    const parsed = anyValueToJson(kv.value);
    if (parsed !== undefined) map.set(kv.key, parsed);
  }
  return map;
}

function displayString(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function firstStringAttribute(attrs: Map<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = attrs.get(key);
    if (value === undefined || value === null) continue;
    const text = displayString(value);
    if (text) return text;
  }
  return "";
}

/** Unix-nano (string or number, protobuf JSON encoding) -> ISO string. Null when unparseable. */
export function parseNanoTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    const date = new Date(value / 1e6);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const ms = Number(trimmed) / 1e6;
      const date = new Date(ms);
      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }
    // Defensive: accept an ISO timestamp if an exporter sent one.
    const date = new Date(trimmed);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function spanStatus(span: OtlpSpan): { isError: boolean; message: string } {
  const status = span.status;
  if (!status || typeof status !== "object") return { isError: false, message: "" };
  const code = status.code;
  const isError =
    code === 2 || code === "2" || code === "STATUS_CODE_ERROR" || code === "ERROR";
  return {
    isError,
    message: typeof status.message === "string" ? status.message : "",
  };
}

/**
 * Map one span to its parsed form. Returns null when the span cannot be
 * mapped (no usable name) — the caller counts it as rejected and moves on.
 * Span kind is read and ignored: every named span maps, whatever its kind.
 */
export function parseSpan(span: unknown, nowIso: string): ParsedSpan | null {
  if (!span || typeof span !== "object") return null;
  const raw = span as OtlpSpan;
  if (typeof raw.name !== "string" || !raw.name.trim()) return null;

  const attrs = attributesToMap(raw.attributes);
  const tool = firstStringAttribute(attrs, TOOL_NAME_KEYS) || raw.name.trim();
  const args = firstStringAttribute(attrs, TOOL_ARGUMENTS_KEYS);
  const target = firstStringAttribute(attrs, TOOL_TARGET_KEYS) || args || raw.name.trim();
  const { isError, message } = spanStatus(raw);
  const resultAttr = firstStringAttribute(attrs, TOOL_RESULT_KEYS);
  const result = isError
    ? `error: ${message || resultAttr || "span failed"}`
    : resultAttr || message || "completed";

  return {
    traceId: typeof raw.traceId === "string" ? raw.traceId : undefined,
    spanId: typeof raw.spanId === "string" ? raw.spanId : undefined,
    tool: truncate(tool),
    target: truncate(target),
    arguments: truncate(args),
    result: truncate(result),
    isError,
    startIso: parseNanoTimestamp(raw.startTimeUnixNano) ?? nowIso,
    endIso: parseNanoTimestamp(raw.endTimeUnixNano) ?? nowIso,
  };
}

function identityForResource(
  resourceAttrs: Map<string, unknown>,
  scopeName: string,
  scopeVersion: string
): AgentIdentity {
  const nameAttr = resourceAttrs.get("service.name");
  const versionAttr = resourceAttrs.get("service.version");
  const instanceAttr = resourceAttrs.get("service.instance.id");
  const modelAttr = resourceAttrs.get("gen_ai.request.model");
  const name =
    (typeof nameAttr === "string" && nameAttr.trim()) || scopeName || "unknown-service";
  const version =
    (typeof versionAttr === "string" && versionAttr.trim()) || scopeVersion || "unknown";
  const identity: AgentIdentity = {
    name,
    version,
    model:
      typeof modelAttr === "string" && modelAttr.trim() ? modelAttr.trim() : "unknown",
  };
  if (typeof instanceAttr === "string" && instanceAttr.trim()) {
    identity.instanceId = instanceAttr.trim();
  }
  return identity;
}

/**
 * Parse a decoded ExportTraceServiceRequest body. Returns null only when
 * the top level is not an object; a missing resourceSpans is an empty
 * export, and a non-array resourceSpans is a caller error the route 400s
 * on (signalled here by throwing).
 */
export function parseOtlpExport(body: unknown): ParsedExport | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const resourceSpans = (body as { resourceSpans?: unknown }).resourceSpans;
  if (resourceSpans !== undefined && !Array.isArray(resourceSpans)) {
    throw new Error("resourceSpans must be an array");
  }

  const nowIso = new Date().toISOString();
  const resources: ParsedResource[] = [];
  let acceptedSpans = 0;
  let rejectedSpans = 0;

  for (const entry of resourceSpans ?? []) {
    if (!entry || typeof entry !== "object") {
      rejectedSpans += 1;
      continue;
    }
    const rs = entry as OtlpResourceSpans;
    const resourceAttrs = attributesToMap(rs.resource?.attributes);
    const scopeSpans = Array.isArray(rs.scopeSpans) ? rs.scopeSpans : [];

    for (const scopeEntry of scopeSpans) {
      if (!scopeEntry || typeof scopeEntry !== "object") {
        rejectedSpans += 1;
        continue;
      }
      const ss = scopeEntry as OtlpScopeSpans;
      const scopeName =
        typeof ss.scope?.name === "string" ? ss.scope.name.trim() : "";
      const scopeVersion =
        typeof ss.scope?.version === "string" ? ss.scope.version.trim() : "";
      const spans = Array.isArray(ss.spans) ? ss.spans : [];
      const parsed: ParsedSpan[] = [];
      for (const span of spans) {
        const mapped = parseSpan(span, nowIso);
        if (mapped) {
          parsed.push(mapped);
          acceptedSpans += 1;
        } else {
          rejectedSpans += 1;
        }
      }
      if (parsed.length > 0) {
        resources.push({
          identity: identityForResource(resourceAttrs, scopeName, scopeVersion),
          spans: parsed,
        });
      }
    }
  }

  return { resources, acceptedSpans, rejectedSpans };
}

export type TelemetryEventInput = {
  eventType: string;
  timestamp: string;
  payload: Record<string, unknown>;
};

/**
 * Telemetry events for one parsed resource: tool.invocation at span start
 * and tool.decision at span end for every span, plus one synthesized
 * agent.heartbeat (the trace is active, so the agent is alive). Payloads
 * follow the core SDK shapes (agentId, tool, target, result, message,
 * level) with two additions: `action` carries the tool name so the
 * telemetry-analysis loop detector (which reads payload.action) sees it,
 * and spanId/traceId/serviceInstanceId carry OTLP correlation.
 */
export function buildEventsForResource(
  agentId: string,
  resource: ParsedResource
): TelemetryEventInput[] {
  const events: TelemetryEventInput[] = [];
  const instanceId = resource.identity.instanceId;

  for (const span of resource.spans) {
    const correlation: Record<string, unknown> = { action: span.tool };
    if (span.traceId) correlation.traceId = span.traceId;
    if (span.spanId) correlation.spanId = span.spanId;
    if (instanceId) correlation.serviceInstanceId = instanceId;

    events.push({
      eventType: "tool.invocation",
      timestamp: span.startIso,
      payload: {
        agentId,
        tool: span.tool,
        target: span.target,
        result: "started",
        message: `Tool ${span.tool} called on ${span.target}: started.`,
        level: "INFO",
        ...correlation,
      },
    });
    events.push({
      eventType: "tool.decision",
      timestamp: span.endIso,
      payload: {
        agentId,
        tool: span.tool,
        target: span.target,
        result: span.result,
        message: `Tool ${span.tool} completed on ${span.target}: ${span.result}.`,
        level: span.isError ? "ERROR" : "INFO",
        ...correlation,
      },
    });
  }

  const lastEnd = resource.spans.reduce(
    (latest, span) => (span.endIso > latest ? span.endIso : latest),
    resource.spans[0].endIso
  );
  const heartbeatPayload: Record<string, unknown> = {
    agentId,
    message: "Agent heartbeat.",
    level: "INFO",
  };
  if (instanceId) heartbeatPayload.serviceInstanceId = instanceId;
  events.push({
    eventType: "agent.heartbeat",
    timestamp: lastEnd,
    payload: heartbeatPayload,
  });

  return events;
}
