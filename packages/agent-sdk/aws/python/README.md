# AAGATE AWS Adapter — Python

Report an Amazon Bedrock agent run and a Strands agent run to AAGATE
as telemetry. Two mappings, one package:

| Bedrock trace event | AAGATE telemetry |
| ------------------- | ---------------- |
| First `trace` event of a session | `register()`, then a "Run started." `agent.heartbeat`; re-sent every 60 s while the stream is being consumed |
| `orchestrationTrace.invocationInput` | `tool.invocation`, keyed by `traceId` |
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

The Bedrock trace exists ONLY in the `invoke_agent(enableTrace=True)`
response stream and is not persisted — the wrapper captures it live
and yields every stream event unchanged, so existing `for event in
response["completion"]` code works untouched.

## Install

`boto3` and `strands-agents` are optional dependencies, not forced
installs. Install only the one you run. The versions are PINNED —
trace shapes and hook events are verified against exactly these
releases (verified 2026-11-28):

```sh
pip install boto3==1.44.13 strands-agents==1.68.0
# or: pip install -e ".[bedrock,strands]"  (from this directory)
```

The core AAGATE SDK (`packages/agent-sdk/python`) is standard-library
only and must be on `PYTHONPATH` alongside this package, as in the
examples.

## Quickstart — Bedrock

```python
import boto3
from aagate_aws.bedrock_wrapper import run_bedrock_with_aagate

client = boto3.client("bedrock-agent-runtime", region_name="us-east-1")
text = b"".join(
    event["chunk"]["bytes"]
    for event in run_bedrock_with_aagate(
        client,
        agent_id="AGENT123",
        agent_alias_id="TSTALIASID",
        session_id="session-1",
        input_text="What is the weather in Paris?",
        base_url="http://localhost:9002",
    )
    if "chunk" in event
)
print(text.decode())
```

Pass `name="WeatherAgent"` for a friendlier registered name: the
service model has no `agentName` on `TracePart`, so live runs
register under `bedrock-agent-<agentId>` by default. Pass your own
`tracer=` to reuse one tracer across turns of a session.

## Quickstart — Strands

```python
from strands import Agent, tool
from strands.models.bedrock import BedrockModel
from aagate_aws.strands_hooks import create_aagate_hooks

@tool
def get_weather(city: str) -> str:
    """Get the weather for a city."""
    return f"sunny in {city}"

provider, state = create_aagate_hooks(
    "http://localhost:9002", name="WeatherAgent",
    model="anthropic.claude-3-5-sonnet-20241022-v2:0",
)
agent = Agent(
    model=BedrockModel(
        model_id="anthropic.claude-3-5-sonnet-20241022-v2:0",
        region_name="us-east-1",
    ),
    tools=[get_weather],
    hooks=[provider],
    name="WeatherAgent",
)
try:
    result = agent("What is the weather in Paris?")
    print(result)
finally:
    state.flush()
```

Any Strands model works — an Ollama model runs fully locally with no
AWS account. Strands' own hooks were verified against a real install
in this adapter's real-wiring tests (a real `Agent` with a stub
model); Ollama itself was not run here.

## Behavior

- **Notify-only.** The wrapper yields stream events unchanged and
  the hooks return `None`, so the agent run is never blocked, failed,
  or cancelled by telemetry. Telemetry sends run on a background
  FIFO queue, failures are logged, and a hook never raises. (This
  matters for Strands: `HookRegistry.invoke_callbacks` propagates
  hook exceptions to the caller, so every callback here catches
  everything.) A failure of `invoke_agent` itself still propagates
  — that is the host run's own failure, not telemetry's.
- **Registration gating.** Telemetry sends are queued behind
  `register()`, so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **Joining.** Bedrock observations look up the invocation by
  `traceId`; without one the decision falls back to the most recently
  started call still open. Strands decisions look up by `toolUseId`,
  falling back to the most recent pending record for the same tool.
- **Error reporting.** A Bedrock `failureTrace` with a pending call
  reports a failed decision; without one it reports an anomaly. A
  Strands tool exception, or a result with `status == "error"`,
  reports a failed decision. A guardrail `INTERVENED` action reports
  a `policy.violation`.
- **Offline example.** `examples/offline_example.py` drives the
  wrapper with a recorded stream and the hooks with fake events and
  prints the events instead of POSTing them. No AWS account, no model
  key, no server:

```sh
python3 examples/offline_example.py
```

## AgentCore

No separate adapter: deployed AgentCore agents flow through
AAGATE's OTLP receiver (`POST /api/otel/v1/traces`) — see the
adapter-root README for the Collector bridge (OTel exporters speak
OTLP/proto; AAGATE accepts OTLP/JSON only). The same OTLP route is
the alternative for Strands
(`StrandsTelemetry().setup_otlp_exporter()`), which also exports
OTLP/proto and needs the same bridge.

## API

- `run_bedrock_with_aagate(client, agent_id, agent_alias_id, session_id, input_text, base_url, *, session_state=None, streaming_configurations=None, tracer=None, sink=None, on_error=None, **tracer_options)` —
  yields the raw stream events unchanged; always passes
  `enableTrace=True`. `tracer_options` may carry `name`, `model`,
  `version`, `capabilities`, `heartbeat_interval_seconds`.
- `AagateBedrockTracer(base_url, agent_id=None, agent_alias_id=None, name=None, model="unknown", version="unknown", capabilities=None, heartbeat_interval_seconds=60.0, sink=None, on_error=None)` —
  `process_event(event)` / `process_trace_part(trace_part)` /
  `wrap_completion(completion)` (yields events unchanged, final
  heartbeat on stream end) / `finish()` / `flush()`.
- `describe_invocation(invocation_input)` — pure `(tool, target, extra)`
  for an `invocationInput`.
- `describe_observation(observation)` — pure
  `(tool, result, success, error, fallback_target)` for an
  `observation`.
- `create_aagate_hooks(base_url, name="Strands Agent", model=None, version="strands-agents-1.68.0", capabilities=None, heartbeat_interval_seconds=60.0, sink=None, on_error=None)` —
  returns `(provider, state)`; pass `provider` in
  `Agent(hooks=[provider])` and call `state.flush()` on shutdown.
- `AagateStrandsState(...)` — `on_before_invocation` /
  `on_after_invocation` / `on_before_tool_call` /
  `on_after_tool_call`, each returning `None` and never raising.
- `describe_tool_result(result, exception)` — pure
  `(result, success, error)` for an `AfterToolCallEvent`.
- `build_tool_decision_event(agent_id, *, function_call_id, tool, target, result, success, error=None, duration_ms=None, extra=None)` —
  pure `tool.decision` builder, same payload shape as `tool.invocation`.
- `describe_tool_target(tool, tool_args)` — pure target derivation
  from tool args (`city`, `file_path`, `command`, `url`, …).

## Tests

Standard library only (`unittest`), offline, no AWS account:

```sh
python3 -m unittest discover -s tests -v
```

The real-wiring tests run only when `boto3` / `strands-agents`
is installed and cover: a real botocore binary event stream decoded
by botocore's own `EventStream` parser driving the tracer (including
the full recorded stream round-tripped through the binary format);
and a real Strands `Agent` with a stub `Model` (scripted tool-call
then text response, plus a failing tool). Covers: action-group and
knowledge-base invocation/decision joining by `traceId` incl. the
missing-id fallback, code-interpreter and collaborator calls,
failure traces with and without a pending call, guardrail
intervention, rationale/model events ignored, malformed events and
telemetry failures never raising, and the `enableTrace=True`
passthrough.
