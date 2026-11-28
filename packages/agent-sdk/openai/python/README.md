# AAGATE adapter for the OpenAI Agents SDK — Python

Reports an OpenAI Agents run to AAGATE as telemetry, with no changes to
agent code: register the agent, report tool calls and decisions,
handoffs, and hosted-tool calls, and synthesize a heartbeat while a run
is active. One `TracingProcessor`, wired in with `add_trace_processor()`.

## Install

`openai-agents` is an **optional dependency** of this package — install
it in your own project (or `pip install -e ".[openai]"` here). Nothing
else in the AAGATE repo depends on it.

```sh
pip install openai-agents
```

The core AAGATE SDK (`aagate_sdk`, in `packages/agent-sdk/python`) must
be importable — the same `sys.path` convention its own examples use.

## Quickstart

```python
from aagate_sdk import AagateClient
from aagate_openai import install_aagate_tracing_for_client

# Point this at your running AAGATE dashboard.
client = AagateClient("http://localhost:9002")

# One call: registers the processor with the SDK's global trace provider.
# The agent registers itself (by name) on its first run.
processor = install_aagate_tracing_for_client(
    client, model="gpt-4.1", version="1.0.0",
)

result = await Runner.run(agent, "What is the weather in Paris?")

# When the process exits, stop the heartbeat threads.
processor.shutdown()
```

Or wire the processor yourself:

```python
from agents.tracing import add_trace_processor
from aagate_openai import create_processor, create_sink

processor = create_processor(
    create_sink("http://localhost:9002"), model="gpt-4.1", version="1.0.0",
)
add_trace_processor(processor)
```

## What gets reported

| Platform event | AAGATE telemetry |
| --- | --- |
| Agent span start | `POST /api/ans` register (by name + model + version, deduped by name) + heartbeat starts |
| Agent span end | Heartbeat stops |
| Function span start | `tool.invocation` (`result: "started"`) |
| Function span end | `tool.decision` (`result` = tool output, or `error: <message>` with level `ERROR` when the span carries an error) |
| Handoff span end | Low-severity report event: `Handoff from <from> to <to>.` (`agent.anomaly.detected`) |
| Response span end, hosted-tool items | `tool.invocation` + `tool.decision` per item, tool name = item type (`web_search_call`, `file_search_call`, `code_interpreter_call`) |

Notes on the mapping, all verified against `openai-agents` 0.26.0:

- **No stable agent id.** Agent spans carry a name but no id and no
  model, so the adapter registers by name + the configured model/version
  and dedupes by name. A second run of the same agent name in the same
  process reuses the first registration. Telemetry is attributed to the
  agent whose span is on top of the stack when the event fires.
- **No heartbeat on the platform.** The adapter starts a heartbeat
  thread on agent-span start and stops it on agent-span end (default
  every 60 seconds, like the core SDK; pass
  `heartbeat_interval_seconds` to change it).
- **Hosted tools have no span of their own.** Web search, file search,
  and code interpreter run server-side; they appear only as output items
  inside the `response` span of the model call that produced them. The
  adapter reads them out of that span. (With a fake `Model` no response
  span is emitted at all — see the tests for how that case is covered.)
- **Capabilities:** the agent span's tool list is empty at span *start*
  (the SDK fills it in at span end), so registration usually records no
  capabilities from the span. Pass `capabilities` in the options if you
  want them recorded.
- **Function span input is empty at span start** in the Python SDK (it
  is filled in before the span ends), so a `tool.invocation` event's
  `target` is empty; the matching `tool.decision` carries the full
  arguments as its `target`. (The TypeScript SDK carries the input at
  span start.)
- **Tool error text is redacted by default.** The SDK sets the span
  error to the generic `Error running tool (non-fatal)` unless
  `trace_include_sensitive_data` is enabled, so that is what the
  `tool.decision` result carries for a failing tool.
- **Handoffs** are reported through the anomaly channel at Low severity
  because the telemetry surface has no dedicated handoff event type.
  They show up on the dashboard; they are not policy violations.
  (Python lowercases the handoff tool name: `transfer_to_specialist`.)
- **Notify-only.** The processor never throws into a run and never
  blocks a tool call. A failed registration or telemetry POST is
  reported through `on_error` (default: print to stderr) and the run
  continues. Sends are synchronous on the run path with a 5-second
  timeout on telemetry POSTs.

## Offline demo

No API key, no dashboard — a fake `Model` run against a logging sink:

```sh
python3 examples/offline_demo.py
```

## Tests

Offline, no API key. A fake `Model` drives real `Runner` runs; the
pure span mapping is tested with plain dicts. With `openai-agents`
installed:

```sh
python3 -m pytest tests/ -q
```

Without it, the pure-mapping tests still run and the processor /
integration tests skip.
