# AAGATE GCP Adapter

Report a Google ADK agent run to AAGATE as telemetry, via ADK
`before_tool` / `after_tool` callbacks. Two implementations of the
same mapping — Python and TypeScript — in `python/` and `typescript/`.

| ADK callback            | AAGATE telemetry                                              |
| ----------------------- | ------------------------------------------------------------- |
| `before_agent_callback` | `register()` once per `invocation_id`, then a "Run started." `agent.heartbeat`; a heartbeat is re-sent every 60 s while the run is active |
| `before_tool_callback`  | `tool.invocation`, keyed by `function_call_id`               |
| `after_tool_callback`   | `tool.decision`, joined to the invocation by `function_call_id` |
| `on_tool_error_callback` (Python only) | `tool.decision` with the failure (`after_tool` never runs when a tool raises in Python) |
| `after_agent_callback`  | final `agent.heartbeat` ("Run finished.")                     |

MCP tools appear as ordinary ADK tools and are reported verbatim as
their tool names. They are NOT routed through AAGATE's tool-gateway:
the gateway is an HTTP proxy, MCP is JSON-RPC with a handshake — that
is a separate feature.

## Version pinning

ADK callback signatures differ across versions, so both implementations
are pinned and verified against one release each:

- Python: `google-adk==2.15.1` (verified 2026-11-28 against the
  installed package). In 2.x the tool callbacks take
  `(tool, args, tool_context)` / `(tool, args, tool_context,
  tool_response)` / `(tool, args, tool_context, error)` and the agent
  callbacks take `(callback_context)`. Older versions used
  `(callback_context, tool_name, args)` for `before_tool` — that form
  is NOT supported here.
- TypeScript: `@google/adk@2.5.0` (verified 2026-11-28 against the
  installed package). In 2.x the tool callbacks take a single object
  argument `{tool, args, context}` / `{tool, args, context, response}`
  and the agent callbacks take the `Context` positionally.

The platform SDKs are optional peer dependencies, installed inside
this directory only, never at the repo root.

## Python or TypeScript?

Both cover the same mapping. The one behavioral difference is failed
tool calls: in Python a raised tool error skips `after_tool`, so the
adapter also wires `on_tool_error_callback` to record the decision;
in TypeScript the runner catches the error, turns it into an
`{error: message}` response, and still runs `after_tool`, so the
`after_tool` callback alone records the failure (a `response.error`
marks the decision failed). See `python/README.md` and
`typescript/README.md` for the per-language quickstarts.

## Managed Agent Engine — no separate adapter

Agents deployed to Vertex AI Agent Engine (managed runtime) do NOT
get a separate adapter. They flow through AAGATE's OTLP receiver
(`POST /api/otel/v1/traces`, see
`src/app/api/otel/v1/traces/README.md`) instead:

- The managed runtime emits OpenTelemetry spans for each step, tool
  call, model call, and memory call, and ADK's telemetry setup reads
  the standard `OTEL_EXPORTER_OTLP_ENDPOINT` /
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` environment variables
  (verified in `google-adk` 2.15.1, `telemetry/setup.py`).
- One catch: ADK's built-in exporter speaks OTLP/**proto** over HTTP,
  while AAGATE's receiver accepts OTLP/**JSON** only (no gRPC, no
  protobuf). Pointing the ADK exporter straight at AAGATE will not
  parse. Put an OpenTelemetry Collector in between: ADK exports
  OTLP/proto to the Collector, and the Collector's `otlphttp` exporter
  sends JSON to AAGATE:

```yaml
# collector.yaml (sketch)
receivers:
  otlp:
    protocols:
      http:
exporters:
  otlphttp/aagate:
    endpoint: https://<aagate-host>/api/otel/v1/traces
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlphttp/aagate]
```

- The receiver maps span start to `tool.invocation`, span end to
  `tool.decision` (span status ERROR makes the decision failed), and
  synthesizes one `agent.heartbeat` per export. Agent identity comes
  from the resource's `service.name` / `service.version`, deduped by
  name — the same rule as the callback adapters.

## Behavior

- **Notify-only.** Callbacks return `None` / `undefined`, so ADK
  always proceeds with the tool call, and (Python) a tool error still
  propagates as usual. Telemetry sends are fire-and-forget, failures
  are logged, and a callback never raises. A failed telemetry POST
  cannot fail a tool call.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **No stable agent id.** ADK agents are defined in code, so each run
  registers a fresh agent by name + model + version.
- **Joining.** `after_tool` / `on_tool_error` look up the
  `before_tool` record by `function_call_id` (set by ADK from the
  model's function-call id). If it is missing — a hand-built context,
  a resumed session — the decision still emits from the callback
  input, falling back to the most recent pending record for that tool.
- **Offline.** Both implementations ship an offline example that
  drives the callbacks with fake inputs and prints the events instead
  of POSTing them. No GCP account, no model key, no server.

## Tests

Python (stdlib `unittest`, offline; the two real-wiring tests run
only when `google-adk` is installed, using a stub `BaseLlm` model):

```sh
cd python
python3 -m unittest discover -s tests -v
```

TypeScript (root Vitest; the real-wiring tests dynamically import
`@google/adk` and skip when it is not installed):

```sh
npm test   # from the repo root
```

The adapter typechecks with its own config once its SDK is installed
(the root `tsconfig.json` excludes the adapter trees):

```sh
npm run typecheck   # from packages/agent-sdk/gcp
```
