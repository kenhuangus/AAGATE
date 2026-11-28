# AAGATE Microsoft Adapter — Python

Report Microsoft agent activity to AAGATE as telemetry. Three
disjoint surfaces, one package:

| Surface | Mechanism | AAGATE telemetry |
| ------- | --------- | ---------------- |
| Semantic Kernel filter | `kernel.add_filter(FilterTypes.FUNCTION_INVOCATION, filter_fn)` | Filter call start → `tool.invocation`, keyed by a synthetic call id; call end → `tool.decision`, joined by that id |
| Agent Framework middleware | `@function_middleware`, passed as `middleware=[...]` to `Agent` | Same two events, via the same state object |
| Azure AI Agent Service (Foundry) | Poll run steps via the REST endpoint | First sight of a tool call in a step → `tool.invocation`, keyed by the tool call id; step terminal → `tool.decision` |
| Copilot Studio | Poll Application Insights `customEvents` with KQL | One row → `tool.invocation` + `tool.decision` as a post-hoc pair, with `sourceTimestamp` and `ingestLagMs` on both events |

Every surface registers once and synthesizes a heartbeat while a run
is active. Every surface is notify-only: a failed telemetry POST is
logged, never raised into the host run, and the filter/middleware
never short-circuits or rewrites a call. A raised tool error is
recorded as a failed decision and then re-raised — that is the
tool's failure, not telemetry's.

## Install

Each platform SDK is an optional dependency, not a forced install.
Install only the one you run. The versions are PINNED — filter and
step shapes are verified against exactly these releases (verified
2026-11-28):

```sh
pip install semantic-kernel==1.47.0
pip install agent-framework-core==1.26.0
pip install azure-ai-agents==1.2.0b6 azure-identity==1.27.0
pip install azure-monitor-query==2.0.0 azure-identity==1.27.0
# or: pip install -e ".[sk,agent-framework,foundry,copilot]"  (from this directory)
```

Pin the Agent Framework *core* package, not the `agent-framework`
metapackage: the metapackage pulls `agent-framework-core[all]`,
whose `mcp>=2.2.0` conflicts with `semantic-kernel==1.47.0`'s
`mcp<2.0` (pip refuses to resolve the two together). The core
package alone provides everything this adapter uses
(`function_middleware`, `Agent`, `BaseChatClient`,
`FunctionInvocationLayer`), and `agent-framework-core==1.26.0` +
`semantic-kernel==1.47.0` resolve cleanly in one venv (verified
2026-11-28).

The core AAGATE SDK (`packages/agent-sdk/python`) is standard-library
only and must be on `PYTHONPATH` alongside this package, as in the
examples.

## Quickstart — Semantic Kernel

```python
from semantic_kernel import Kernel
from semantic_kernel.filters import FilterTypes
from aagate_microsoft.sk_filter import create_aagate_sk_filter

filter_fn, state = create_aagate_sk_filter(
    "http://localhost:9002", name="WeatherAgent", model="gpt-4o-mini",
)
kernel = Kernel()
kernel.add_plugin(WeatherPlugin(), plugin_name="tools")
kernel.add_filter(FilterTypes.FUNCTION_INVOCATION, filter_fn)
try:
    await kernel.invoke(plugin_name="tools", function_name="get_weather",
                        arguments=KernelArguments(city="Paris"))
finally:
    state.finish_run()   # final "Run finished." heartbeat
    state.flush()
```

## Quickstart — Agent Framework

```python
from agent_framework import Agent
from aagate_microsoft.sk_filter import create_aagate_function_middleware

middleware_fn, state = create_aagate_function_middleware(
    "http://localhost:9002", name="WeatherAgent", model="gpt-4o-mini",
)
agent = Agent(client=client, tools=[get_weather],
              middleware=[middleware_fn])
try:
    await agent.run("What is the weather in Paris?")
finally:
    state.finish_run()
    state.flush()
```

Note the framework difference, verified against the installed
packages: Semantic Kernel calls `next(context)`; Agent Framework
1.26.0 calls `next()` with NO arguments (calling `next(context)`
raises inside the pipeline). The adapter handles each correctly.
`ChatAgent` from the 1.0 docs no longer exists in 1.26.0 — the agent
class is `Agent`, and a stub chat client needs the
`FunctionInvocationLayer` mixin or the agent warns and never invokes
functions.

## Quickstart — Foundry run-steps polling

```python
from aagate_microsoft.foundry_run_steps import (
    AagateFoundryPoller, create_rest_fetcher,
)

fetcher = create_rest_fetcher(
    "https://<ai-services>.services.ai.azure.com/api/projects/<project>",
)
poller = AagateFoundryPoller(
    "http://localhost:9002",
    steps_fetcher=fetcher.list_steps,
    run_fetcher=fetcher.get_run,
)
status = poller.poll_until_terminal(thread_id, run_id)
```

The poller talks to the documented REST endpoint
(`GET .../threads/{thread_id}/runs/{run_id}/steps?api-version=v1`),
not the streaming SSE feed: the exact SSE tool-call event names
were NOT verifiable without a live account, so this adapter does
not guess them. Polling is post-hoc (a tool call is reported when
its step is first seen) and idempotent — a tool call id seen in an
earlier poll is never reported twice, and an `in_progress` step
yields an invocation now and its decision on a later poll.

## Quickstart — Copilot Studio App Insights polling

```python
from aagate_microsoft.copilot_poller import CopilotPoller, create_logs_client

poller = CopilotPoller(
    "http://localhost:9002",
    query_client=create_logs_client(),   # LogsQueryClient (DefaultAzureCredential)
    workspace_id="<app-insights-workspace-id>",
    name="Support Agent",
)
poller.poll_once()          # one KQL query, reports new tool calls
stop = poller.poll_loop()   # or poll every 5 minutes until stop() is called
```

**Lag is the point of this poller.** Agent-level App Insights
telemetry arrives minutes after the conversation; the
environment-level export (preview, Managed Environments only) can
take up to 24 hours. The poll interval is 5 minutes by default with
a 1-hour lookback overlap; dedupe makes the overlap safe. Every
event carries `sourceTimestamp` and `ingestLagMs`.

## Behavior

- **Notify-only.** Telemetry sends run on a background thread,
  failures are logged, and a poll/filter never raises into the host
  run.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **Joining.** SK/AF calls are joined by a synthetic call id
  (`sk-call-<n>` — Semantic Kernel has no per-call id). Foundry
  calls are joined by the tool call id from the step. Copilot calls
  are joined by a synthetic id derived from
  conversation+tool+timestamp.
- **Foundry function results.** Run steps carry a function call's
  `name` and `arguments` but NOT its output, so a function
  decision's `result` is `"ok"` unless the step failed.
  Azure-function calls do carry an output and report it.
- **Offline example.** `examples/offline_example.py` drives all
  three surfaces with fake inputs and prints the events instead of
  POSTing them.

## UNVERIFIED — what was NOT confirmed against a real account

- **Foundry streaming SSE tool-call event names** — not verified;
  the adapter polls REST run steps instead of guessing them.
- **Foundry Entra token scope** — `create_rest_fetcher` uses
  `DefaultAzureCredential().get_token("https://ai.azure.com/.default")`
  by default. That scope has not been confirmed against a live
  project; pass your own `get_token` callable to override it.
- **Copilot Studio event names and `customDimensions` keys** — the
  default KQL and row mapper are a starting point. The mapper tries
  the documented candidates and skips rows it cannot identify;
  treat the first run as a calibration run.
- **Copilot Studio environment-level export** — preview, Managed
  Environments only, up to 24h before data appears.
- **Dataverse** — no transcript JSON schema was verified, so no
  Dataverse parser is shipped rather than a guessed one.

See the adapter-level `README.md` (`packages/agent-sdk/microsoft/`)
for the full verified/UNVERIFIED record.
