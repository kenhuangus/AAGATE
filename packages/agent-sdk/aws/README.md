# AAGATE AWS Adapter

Report an Amazon Bedrock agent run and a Strands agent run to AAGATE
as telemetry. Two implementations of the same mapping — Python and
TypeScript — in `python/` and `typescript/`.

| Bedrock trace event | AAGATE telemetry |
| ------------------- | ---------------- |
| First `trace` event of a session | `register()` (name `bedrock-agent-<agentId>`, or the configured `name`), then a "Run started." `agent.heartbeat`; re-sent every 60 s while the stream is being consumed |
| `orchestrationTrace.invocationInput` (action group / knowledge base / code interpreter / collaborator) | `tool.invocation`, keyed by `traceId` |
| `orchestrationTrace.observation` | `tool.decision`, joined to the invocation by `traceId` |
| `failureTrace` | `tool.decision` with the failure when a call is pending, else an `agent.anomaly.detected` event |
| `guardrailTrace` with action `INTERVENED` | `policy.violation` |
| Stream end | final `agent.heartbeat` ("Run finished.") |

| Strands hook | AAGATE telemetry |
| ------------ | ---------------- |
| `BeforeInvocationEvent` | `register()` on first invocation, then a "Run started." `agent.heartbeat`; re-sent every 60 s while the invocation is active |
| `BeforeToolCallEvent` | `tool.invocation`, keyed by `toolUseId` |
| `AfterToolCallEvent` | `tool.decision`, joined to the invocation by `toolUseId` |
| `AfterInvocationEvent` | final `agent.heartbeat` ("Run finished.") |

## Version pinning

Trace shapes and hook events are verified against one release each:

- Python: `boto3==1.44.13`, `strands-agents==1.68.0` (verified
  2026-11-28 against the installed packages — the trace shapes by
  introspecting boto3's `bedrock-agent-runtime` service model, the
  hook events by driving a real `Agent` with a stub model).
- TypeScript: `@aws-sdk/client-bedrock-agent-runtime@3.1179.0`,
  `@strands-agents/sdk@1.27.0` (verified 2026-11-28 against the
  installed packages).

The platform SDKs are optional peer dependencies, installed inside
this directory only, never at the repo root.

## Python or TypeScript?

Both cover the same mapping. The differences are in how the
platforms surface hooks:

- Bedrock: identical in both languages — the wrapper yields the raw
  `invoke_agent` stream events unchanged and reports trace events as
  a side effect.
- Strands: Python takes `hooks=[provider]` on the `Agent`
  constructor; TypeScript has no `hooks` option on the `Agent`
  constructor, so hooks attach with `agent.addHook(EventClass,
  callback)` — `aagateHooks()` returns an `attach(agent)` helper
  that does that for all four events.
- The TypeScript `AfterToolCallEvent` has no `duration` field (the
  Python one does), so the TypeScript adapter measures duration
  from the pending record instead.

See `python/README.md` and `typescript/README.md` for the
per-language quickstarts.

## Bedrock Agents: traces exist only in the stream

A Bedrock agent trace is not persisted anywhere. It exists only in
the `invoke_agent(enableTrace=True)` response stream, and if the
caller does not capture it, it is gone. This wrapper is the capture
point: `run_bedrock_with_aagate` / `runBedrockWithAagate` calls
`invoke_agent` with `enableTrace=True` and yields every stream event
unchanged, so existing `for event in response["completion"]` /
`for await (const event of response.completion)` code works
untouched.

Two shape facts that tripped up the first version of this adapter,
both settled against the service model rather than the user-guide
prose:

- The user guide shows an `agentName` field on `TracePart`, but
  neither boto3 1.44.13's nor the JS SDK 3.1179.0's `TracePart`
  type has such a member, so a live run registers under
  `bedrock-agent-<agentId>`. Pass `name=` to the tracer for a
  friendlier name.
- The user guide writes the guardrail action as
  `GUARDRAIL_INTERVENED`, but the service-model enum is
  `INTERVENED | NONE` — the model is authoritative, and the adapter
  matches `INTERVENED`.

Also note the JS SDK's own docstring: Bedrock Agents (now Bedrock
Agents Classic) is no longer open to new customers. Existing
customers can continue to use the service as normal; new AWS agent
work should target AgentCore (below).

## AgentCore: no separate adapter

Agents deployed to Bedrock AgentCore do NOT get a separate adapter.
They flow through AAGATE's OTLP receiver (`POST
/api/otel/v1/traces`, see `src/app/api/otel/v1/traces/README.md`)
instead:

- The AgentCore runtime is auto-instrumented with OpenTelemetry
  (ADOT): model and tool calls become `gen_ai.*` spans. Its exporter
  speaks OTLP/**proto** over HTTP, and AAGATE's receiver now accepts
  that directly (`Content-Type: application/x-protobuf`, see
  `src/app/api/otel/v1/traces/README.md`) — point the exporter straight
  at AAGATE, no Collector in between:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://<aagate-host>/api/otel/v1/traces
```

  A Collector is only still needed for OTLP/gRPC exporters, for fan-out
  to more than one backend, or for Collector-side batching, sampling, or
  retry policy.

- The receiver maps span start to `tool.invocation`, span end to
  `tool.decision` (span status ERROR makes the decision failed), and
  synthesizes one `agent.heartbeat` per export. Agent identity comes
  from the resource's `service.name` / `service.version`, deduped by
  name — the same rule as the callback adapters.

The same OTLP route is the alternative for Strands: Strands ships
built-in telemetry (`StrandsTelemetry().setup_otlp_exporter()` in
Python, `setupOtlpExporter()` in TypeScript), and its exporter is
OTLP/proto over HTTP (verified in `strands-agents` 1.68.0,
`telemetry/config.py`), which the receiver now accepts directly — point
it at `https://<aagate-host>/api/otel/v1/traces` with no Collector in
between. The hooks in this adapter are the direct path — no collector,
no OTel plumbing.

## Behavior

- **Notify-only.** The wrapper yields stream events unchanged and
  the hooks return `None` / `undefined`, so the agent run is never
  blocked, failed, or cancelled by telemetry. Telemetry sends run
  on a background queue, failures are logged, and a callback never
  raises. A failed telemetry POST cannot fail a tool call. A failure
  of `invoke_agent` itself, or an error event in the stream, still
  propagates to the caller — those are the host run's own failures,
  not telemetry's.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **Stable agent identity (Bedrock).** Bedrock agents have a
  server-side id (`agentId` + alias), so each session registers
  under `bedrock-agent-<agentId>` (or the configured name). Strands
  agents are defined in code, so each agent registers once per agent
  name.
- **Joining.** Bedrock observations look up the invocation by
  `traceId` (the step's trace id, carried on both sides). Without a
  `traceId` the decision falls back to the most recently started
  call still open. Strands decisions look up by `toolUseId`, falling
  back to the most recent pending record for the same tool.
- **Offline.** Both implementations ship an offline example that
  drives the wrapper/hooks with fake inputs and prints the events
  instead of POSTing them. No AWS account, no model key, no server.

## Tests

Python (stdlib `unittest`, offline; the real-wiring tests run only
when `boto3` / `strands-agents` is installed):

```sh
cd python
python3 -m unittest discover -s tests -v
```

TypeScript (root Vitest; the real-wiring tests dynamically import
the AWS SDKs and skip when they are not installed):

```sh
npm test   # from the repo root
```

The adapter typechecks with its own config once its SDKs are
installed (the root `tsconfig.json` excludes the adapter trees):

```sh
npm run typecheck   # from packages/agent-sdk/aws
```

The real-wiring tests cover: a real botocore binary event stream
decoded by botocore's own `EventStream` parser driving the Bedrock
tracer; a real `InvokeAgentCommand` built with `enableTrace: true`;
and a real Strands `Agent` with a stub model (scripted tool-call
then text response, plus a failing tool) in both languages.
