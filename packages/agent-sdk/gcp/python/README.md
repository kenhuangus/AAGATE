# AAGATE GCP Adapter — Python

Report an ADK agent run to AAGATE as telemetry, via ADK
`before_tool` / `after_tool` callbacks. One callback per event:

| ADK callback             | AAGATE telemetry                                              |
| ------------------------ | ------------------------------------------------------------- |
| `before_agent_callback`  | `register()` once per `invocation_id`, then a "Run started." `agent.heartbeat`; re-sent every 60 s while the run is active |
| `before_tool_callback`   | `tool.invocation`, keyed by `function_call_id`               |
| `after_tool_callback`    | `tool.decision`, joined to the invocation by `function_call_id` |
| `on_tool_error_callback` | `tool.decision` with the failure (`after_tool` never runs when a tool raises, so this is the only record of a failed call) |
| `after_agent_callback`   | final `agent.heartbeat` ("Run finished.")                     |

MCP tools appear as ordinary ADK tools and are reported verbatim as
their tool names. They are NOT routed through AAGATE's tool-gateway:
the gateway is an HTTP proxy, MCP is JSON-RPC with a handshake — that
is a separate feature.

## Install

`google-adk` is an optional dependency, not a forced install.
Install it only where you run ADK. The version is PINNED — ADK
callback signatures differ across versions, and this adapter is
written and tested against exactly this release (verified 2026-11-28):

```sh
pip install google-adk==2.15.1
# or: pip install -e ".[adk]"  (from this directory)
```

The core AAGATE SDK (`packages/agent-sdk/python`) is standard-library
only and must be on `PYTHONPATH` alongside this package, as in the
examples.

## Quickstart

```python
from google.adk.agents import LlmAgent
from google.adk.tools import FunctionTool
from aagate_gcp.aagate_callbacks import (
    create_aagate_callbacks,
    run_adk_with_aagate,
)

def get_weather(city: str) -> str:
    """Get the weather for a city."""
    return f"sunny in {city}"

async def main():
    callbacks, state = create_aagate_callbacks(
        "http://localhost:9002",
        name="WeatherAgent",
        model="gemini-2.5-flash",
    )
    agent = LlmAgent(
        name="WeatherAgent",
        model="gemini-2.5-flash",
        tools=[FunctionTool(get_weather)],
        **callbacks,   # before/after agent, before/after tool, on_tool_error
    )
    async for event in run_adk_with_aagate(
        agent, "What is the weather in Paris?", "http://localhost:9002",
        state=state,
    ):
        ...  # handle ADK events

asyncio.run(main())
```

Or attach the callbacks to your own `Runner`:

```python
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from aagate_gcp.aagate_callbacks import create_aagate_callbacks

callbacks, state = create_aagate_callbacks("http://localhost:9002")
agent = LlmAgent(name="WeatherAgent", model="gemini-2.5-flash",
                 tools=[...], **callbacks)
session_service = InMemorySessionService()
await session_service.create_session(
    app_name="aagate", user_id="user-1", session_id="session-1")
runner = Runner(app_name="aagate", agent=agent,
                session_service=session_service)
try:
    async for event in runner.run_async(
        user_id="user-1", session_id="session-1",
        new_message=types.Content(role="user",
                                  parts=[types.Part(text="...")]),
    ):
        ...  # handle ADK events
finally:
    await state.flush()
```

## Behavior

- **Notify-only.** Every callback returns `None`, so ADK always
  proceeds with the tool call and a tool error still propagates as
  usual. Telemetry sends are fire-and-forget (the blocking `urllib`
  POST runs in a thread via `asyncio.to_thread`), failures are logged,
  and a callback never raises. A failed telemetry POST cannot fail a
  tool call.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **No stable agent id.** Each run registers a fresh agent; the name
  is set in code (`name`, default `"ADK Agent"`).
- **Joining.** `after_tool` / `on_tool_error` look up the
  `before_tool` record by `function_call_id`; if it is missing (e.g.
  the run resumed mid-call) the decision is still emitted from the
  callback input.
- **Error dicts.** A tool result that carries an `error` key is
  reported as a failed decision, matching the TypeScript adapter
  (where the runner normalizes thrown errors into that shape).
- **Offline example.** `examples/offline_example.py` drives the
  callbacks with fake inputs and prints the events instead of POSTing
  them. No GCP account, no model key, no server:

```sh
python3 examples/offline_example.py
```

## Managed Agent Engine

No separate adapter: deployed Agent Engine agents flow through
AAGATE's OTLP receiver (`POST /api/otel/v1/traces`) — see the
adapter-root README for the Collector bridge (ADK exports OTLP/proto;
AAGATE accepts OTLP/JSON only).

## API

- `create_aagate_callbacks(base_url, name="ADK Agent", model=None, version="google-adk-2.15.1", capabilities=None, heartbeat_interval_seconds=60.0, sink=None, on_error=None)` —
  returns `(callbacks, state)`. `await state.flush()` awaits in-flight
  telemetry.
- `run_adk_with_aagate(agent, prompt, base_url, **options)` — one turn
  with the callbacks attached, yielding ADK events. `options` may carry
  `state` (flushed on exit), `user_id`, and `session_id`.
- `build_tool_decision_event(agent_id, *, function_call_id, tool, target, result, success, error=None, duration_ms=None)` —
  pure `tool.decision` builder, same payload shape as `tool.invocation`.
- `describe_tool_target(tool, tool_args)` — pure target derivation from
  tool args (`city`, `file_path`, `command`, `url`, …).

## Tests

Standard library only (`unittest`), offline, no GCP account:

```sh
python3 -m unittest discover -s tests -v
```

The two real-wiring tests run only when `google-adk` is installed
and drive a real `Runner` with a stub `BaseLlm` model (scripted
function-call then text response, plus a failing tool). Covers:
`before_tool` → invocation, `after_tool` → joined decision,
`on_tool_error` → decision with the error, error-dict results,
`function_call_id` joining incl. the missing-id fallback, `mcp__`
names verbatim, `before_agent` → register once per invocation plus
heartbeats, and telemetry failures never raising out of a callback.
