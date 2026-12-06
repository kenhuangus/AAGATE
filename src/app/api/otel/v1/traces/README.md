# OTLP receiver — POST /api/otel/v1/traces

Accepts OTLP trace exports (the `ExportTraceServiceRequest` message) in
both wire formats and converts them into the telemetry events the AAGATE
scorer understands:

- OTLP/**JSON** (`Content-Type: application/json`) — the protobuf JSON
  encoding, as sent by an OTLP/HTTP exporter. Parsed by hand, no library.
- OTLP/**protobuf** (`Content-Type: application/x-protobuf`) — the binary
  wire encoding, as sent by Google ADK and Strands exporters. Decoded
  with protobufjs against the vendored opentelemetry-proto v1.5.0 schema
  (`src/lib/otlp-proto/`, embedded by
  `scripts/generate-otlp-proto-embed.mjs` into
  `src/lib/otlp-proto-schema.ts`; see `src/lib/otlp-proto.ts`), then fed
  through the same mapping as JSON, so identical spans produce identical
  events in either format. There is no OTLP/gRPC endpoint.

No Collector is needed for OTLP/HTTP exporters in either format — point
the exporter straight at this route:

```sh
# ADK / Strands (OTLP/proto over HTTP)
OTEL_EXPORTER_OTLP_ENDPOINT=http://<aagate-host>/api/otel/v1/traces
# or, equivalently, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT set to the same URL
```

A Collector is only still needed for OTLP/**gRPC** exporters, for
fan-out to more than one backend, or for Collector-side batching,
sampling, or retry policy — none of which the receiver itself requires.

Example (minimal; `curl -X POST localhost:9002/api/otel/v1/traces -H
'Content-Type: application/json' -d @export.json`):

```json
{
  "resourceSpans": [
    {
      "resource": {
        "attributes": [
          { "key": "service.name", "value": { "stringValue": "research-agent" } },
          { "key": "service.version", "value": { "stringValue": "1.4.0" } },
          { "key": "service.instance.id", "value": { "stringValue": "pod-7" } }
        ]
      },
      "scopeSpans": [
        {
          "scope": { "name": "my-instrumentation", "version": "0.9.0" },
          "spans": [
            {
              "traceId": "5b8efff798038103d269b633813fc60c",
              "spanId": "eee19b7ec3c1b174",
              "name": "search.web",
              "kind": 2,
              "startTimeUnixNano": "1793299200000000000",
              "endTimeUnixNano": "1793299201500000000",
              "attributes": [
                { "key": "gen_ai.tool.name", "value": { "stringValue": "web_search" } },
                { "key": "tool.target", "value": { "stringValue": "https://example.com" } },
                { "key": "gen_ai.tool.call.arguments", "value": { "stringValue": "{\"query\": \"MAESTRO\"}" } }
              ],
              "status": { "code": 1 }
            }
          ]
        }
      ]
    }
  ]
}
```

## Mapping

| OTLP input | AAGATE output |
|---|---|
| Resource `service.name` (+ `service.version`, `gen_ai.request.model`) | Agent identity: register by name + version, dedupe by name (same rule as the OpenAI/Anthropic adapters). First sight also publishes `agent.registered` (source `OTLP`), so the agent appears in the live-agents and events views. The agent id is deterministic: `otel-<slug of service.name>`. |
| Resource `service.instance.id` | `serviceInstanceId` on every event from that resource, so instances of one service stay distinguishable. |
| Span start | `tool.invocation` (result `started`), timestamped at `startTimeUnixNano`. |
| Span end | `tool.decision`, timestamped at `endTimeUnixNano`. |
| Span `status.code` 2 / `STATUS_CODE_ERROR` | Failed decision: result `error: <status message>`, level `ERROR`. Any other status is a completed decision (result from the result attributes below, else the status message, else `completed`). |
| One export with ≥ 1 accepted span, per resource | One synthesized `agent.heartbeat` (timestamped at the latest span end). The platforms have no heartbeat concept; the export itself proves the agent is alive. |
| Span `traceId` / `spanId` | `traceId` / `spanId` on both events, for correlation. |

Event payloads follow the core SDK shapes (`agentId`, `tool`, `target`,
`result`, `message`, `level`) with one addition: `action` carries the tool
name, because `telemetry-analysis` loop detection reads `payload.action`.

## Attributes read

Resource attributes:

- `service.name` — agent name. Missing: the scope name, else `unknown-service`.
- `service.version` — agent version. Missing: the scope version, else `unknown`.
- `service.instance.id` — instance id, carried on every event.
- `gen_ai.request.model` — agent model. Missing: `unknown`.

Span attributes, first match wins within each row:

- Tool name: `gen_ai.tool.name`, `tool.name`, `mcp.tool.name`; else the span name.
- Target: `tool.target`, `gen_ai.tool.call.id`, `http.url`, `db.name`; else the
  (truncated) arguments; else the span name.
- Arguments: `gen_ai.tool.call.arguments`, `tool.arguments`, `tool.parameters`,
  `tool.args`. Object/array values are JSON-stringified.
- Result: `gen_ai.tool.call.result`, `tool.result`, `tool.output`, `tool.response`.

Attribute values use the protobuf JSON `AnyValue` encoding (`stringValue`,
`intValue`, `boolValue`, `doubleValue`, `bytesValue`, `arrayValue`,
`kvlistValue`). Long fields are truncated to 1000 characters, the same cap
the OpenAI adapter uses.

Timestamps are `startTimeUnixNano` / `endTimeUnixNano` (numeric strings, per
the protobuf JSON encoding; plain numbers are also accepted). A missing or
unparseable timestamp falls back to the time the export was received.

## Attributes and fields ignored (never rejected)

- Span `kind` — every named span maps, whatever its kind (numeric or
  string form). Unknown kinds are ignored, not rejected.
- Span `events`, `links`, `parentSpanId`, `flags`, `dropped*Count` fields.
- `schemaUrl`, instrumentation scope fields other than name/version.
- Any resource, scope, or span attribute not listed above, and any unknown
  top-level or nested field.

## Protobuf decoding

The binary path decodes to exactly the JSON shape above before mapping,
so the two formats are interchangeable:

- `traceId` / `spanId` (bytes on the wire) become lowercase hex strings.
- `AnyValue.bytesValue` (bytes on the wire) becomes a base64 string, the
  protobuf JSON encoding.
- `startTimeUnixNano` / `endTimeUnixNano` (fixed64) become decimal
  strings; `status.code` becomes its numeric enum value.
- Unknown fields in the message are ignored, never rejected. Bytes that
  do not parse as protobuf at all (truncated varints, bad wire types,
  trailing garbage) are a 400; bytes that parse but carry only unknown
  fields decode to an effectively empty export.

## Failure semantics (notify-only)

- Malformed JSON, malformed protobuf bytes, a non-object body, or a
  non-array `resourceSpans` → 400. An unsupported `Content-Type`
  (anything other than `application/json` or `application/x-protobuf`)
  → 400. A missing `resourceSpans` is an empty export → 202 with zero
  events, as is an empty protobuf body.
- A span with no usable name, or a non-object entry in `resourceSpans` /
  `scopeSpans` / `spans`, is skipped and counted in `rejectedSpans`; the
  rest of the batch still ingests.
- A resource whose registration fails is skipped the same way.

Success response (202):

```json
{
  "status": "accepted",
  "acceptedSpans": 1,
  "rejectedSpans": 0,
  "eventsPublished": 3,
  "agentsRegistered": ["otel-research-agent"]
}
```

`eventsPublished` counts the `tool.invocation` + `tool.decision` events (2
per span) and the synthesized heartbeat (1 per resource). The
`agent.registered` event published for a newly registered agent is not
counted here. `agentsRegistered` lists only agents registered by this
export; already-known names are reused, not re-registered.
