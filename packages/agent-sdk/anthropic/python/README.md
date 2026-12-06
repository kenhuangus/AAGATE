# AAGATE Anthropic Adapter — Python

Report a Claude Code session to AAGATE as telemetry, via the Claude Agent
SDK's hooks. One `HookMatcher('*')` per event:

| Hook event           | AAGATE telemetry                                              |
| -------------------- | ------------------------------------------------------------- |
| `SessionStart`       | `register()` once per `session_id` (fresh agent id per session) |
| `PreToolUse`         | `tool.invocation`, keyed by `tool_use_id`                     |
| `PostToolUse`        | `tool.decision`, joined to the invocation by `tool_use_id`    |
| `PostToolUseFailure` | `tool.decision` with the failure (`PostToolUse` never fires on failures) |
| `Stop`               | `agent.heartbeat` ("Turn complete.")                          |
| `SessionEnd`         | `agent.heartbeat` ("Session ended: …")                        |

MCP tools arrive as ordinary tool names (`mcp__server__tool`) and are
reported verbatim. They are NOT routed through AAGATE's tool-gateway: the
gateway is an HTTP proxy, MCP is JSON-RPC with a handshake — that is a
separate feature.

## Install

`claude-agent-sdk` is an optional dependency, not a forced install.
Install it only where you run Claude Code:

```sh
pip install claude-agent-sdk
# or: pip install -e ".[claude]"  (from this directory)
```

The core AAGATE SDK (`packages/agent-sdk/python`) is standard-library
only and must be on `PYTHONPATH` alongside this package, as in the
examples.

## Quickstart

```python
import asyncio
from aagate_anthropic.aagate_hooks import run_claude_with_aagate

async def main():
    async for message in run_claude_with_aagate(
        "Summarize this repo.",
        "http://localhost:9002",
        name="Claude Code",
    ):
        ...  # handle SDK messages

asyncio.run(main())
```

Or attach the hooks to your own `query()` call:

```python
from claude_agent_sdk import ClaudeAgentOptions, query
from aagate_anthropic.aagate_hooks import create_aagate_hooks

hooks, state = create_aagate_hooks("http://localhost:9002")
try:
    async for message in query(
        prompt="Summarize this repo.",
        options=ClaudeAgentOptions(hooks=hooks),
    ):
        ...  # handle SDK messages
finally:
    await state.flush()
```

Note: `SessionStart`/`SessionEnd` are not in this SDK version's
`HookEvent` literal, but the SDK forwards hook entries to the CLI
generically by event name, so they are registered the same way.

## Behavior

- **Non-blocking.** Hook callbacks never await the telemetry POST; sends
  are fire-and-forget (the blocking `urllib` POST runs in a thread via
  `asyncio.to_thread`), failures are logged, and a callback never raises.
  A failed telemetry POST cannot fail a tool call.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If registration
  fails, events are dropped with a log.
- **No stable agent id.** Each session registers a fresh agent; the name
  is set in code (`name`, default `"Claude Code"`).
- **Joining.** `PostToolUse` / `PostToolUseFailure` look up the
  `PreToolUse` record by `tool_use_id`; if it is missing (e.g. the session
  resumed mid-call) the decision is still emitted from the hook input.
- **Environment.** Unlike the TypeScript SDK (where `env` replaces the
  child process environment), the Python SDK merges `env` over the parent
  environment — pass only extras.
- **Offline example.** `examples/offline_example.py` drives the hooks
  with fake inputs and prints the events instead of POSTing them. No CLI,
  no API key, no server:

```sh
python3 examples/offline_example.py
```

## API

- `create_aagate_hooks(base_url, name="Claude Code", model=None, version="claude-agent-sdk", capabilities=None, sink=None, on_error=None)` —
  returns `(hooks, state)`. `await state.flush()` awaits in-flight telemetry.
- `run_claude_with_aagate(prompt, base_url, **options)` — one session with
  hooks attached, yielding SDK messages. Extra `options` pass through to
  `ClaudeAgentOptions`.
- `build_tool_decision_event(agent_id, *, tool_use_id, tool, target, result, success, error=None, duration_ms=None)` —
  pure `tool.decision` builder, same payload shape as `tool.invocation`.
- `describe_tool_target(tool, tool_input)` — pure target derivation from
  tool input (`file_path`, `command`, `url`, …).

## Tests

Standard library only (`unittest`), offline, no API key:

```sh
python3 -m unittest discover -s tests -v
```

The `create_aagate_hooks` wiring test runs only when `claude-agent-sdk`
is installed and skips otherwise. Covers: PreToolUse → invocation,
PostToolUse → joined decision, PostToolUseFailure → decision with the
error, `mcp__` names verbatim, SessionStart → register once per session,
SessionEnd → final heartbeat, and telemetry failures never raising out of
a hook.
