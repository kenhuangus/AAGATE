# AAGATE Microsoft Adapter

Report Microsoft agent activity to AAGATE as telemetry. Three
disjoint surfaces, one package — Microsoft has no single hook that
covers them all:

| Surface | Mechanism | Timeliness |
| ------- | --------- | ---------- |
| (a) Semantic Kernel / Agent Framework code agents | `IFunctionInvocationFilter` equivalent (Python) / `@function_middleware` | Real-time, per call |
| (b) Azure AI Agent Service (Foundry) | Poll run steps via the REST endpoint | Post-hoc, seconds (poll interval) |
| (c) Copilot Studio | Poll Application Insights `customEvents` with KQL | Delayed — minutes (App Insights) to 24h (environment export) |

| Surface event | AAGATE telemetry |
| ------------- | ---------------- |
| SK filter call start / AF middleware call start | `tool.invocation`, keyed by a synthetic call id |
| SK filter call end / AF middleware call end | `tool.decision`, joined by that id; a raised tool error is a failed decision, and the exception still propagates |
| First sight of a tool call in a Foundry step | `tool.invocation`, keyed by the tool call id |
| Foundry step reaches a terminal status | `tool.decision`, joined by that id |
| App Insights row for a Copilot Studio tool call | `tool.invocation` + `tool.decision` as one post-hoc pair, with `sourceTimestamp` and `ingestLagMs` on both events |

Every surface registers once (by name+model for code agents, by the
step's agent id for Foundry runs) and synthesizes a heartbeat while a
run is active — no Microsoft surface has a heartbeat concept. Every
surface is notify-only: a failed telemetry POST is logged, never
raised into the host run, and the filter/middleware never
short-circuits or rewrites a call.

## Layout

- `python/` — all three surfaces (`aagate_microsoft`).
- `typescript/` — surfaces (b) and (c) only (see "Why no TypeScript
  for (a)" below). Both pollers use plain `fetch` against documented
  REST endpoints.

## Install

Each platform SDK is an optional dependency, never a forced install.
Install only the one you run. The versions are PINNED — filter and
step shapes are verified against exactly these releases (verified
2026-11-28):

```sh
pip install semantic-kernel==1.47.0          # (a) Semantic Kernel
pip install agent-framework-core==1.26.0     # (a) Agent Framework (core only — see note below)
pip install azure-ai-agents==1.2.0b6 azure-identity==1.27.0   # (b) Foundry
pip install azure-monitor-query==2.0.0 azure-identity==1.27.0 # (c) Copilot
# or: pip install -e ".[sk,agent-framework,foundry,copilot]"  (from python/)
```

```sh
npm install @azure/identity   # optional, only to mint tokens for the TS quickstarts
```

The core AAGATE SDK (`packages/agent-sdk/python`) is standard-library
only and must be on `PYTHONPATH` alongside this package, as in the
examples.

## Quickstart — (a) Semantic Kernel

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

## Quickstart — (a) Agent Framework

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

## Quickstart — (b) Foundry run-steps polling

```python
from aagate_microsoft.foundry_run_steps import (
    AagateFoundryPoller, create_rest_fetcher,
)

fetcher = create_rest_fetcher(
    "https://<ai-services>.services.ai.azure.com/api/projects/<project>",
    # get_token defaults to DefaultAzureCredential (see UNVERIFIED
    # note below); pass your own callable to override it.
)
poller = AagateFoundryPoller(
    "http://localhost:9002",
    steps_fetcher=fetcher.list_steps,
    run_fetcher=fetcher.get_run,
)
status = poller.poll_until_terminal(thread_id, run_id)  # "completed" | ...
```

TypeScript equivalent (`typescript/examples/quickstart.ts`):

```ts
import { DefaultAzureCredential } from "@azure/identity";
import { FoundryPoller, createRestFetcher } from "./src/foundry.ts";

const credential = new DefaultAzureCredential();
const fetcher = createRestFetcher({
  endpoint: process.env.FOUNDRY_PROJECT_ENDPOINT!,
  getToken: async () => (await credential.getToken("https://ai.azure.com/.default")).token,
});
const poller = new FoundryPoller({
  baseUrl: "http://localhost:9002",
  stepsFetcher: fetcher.listSteps,
  runFetcher: fetcher.getRun,
});
await poller.pollUntilTerminal(threadId, runId);
```

## Quickstart — (c) Copilot Studio App Insights polling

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

The poll interval is 5 minutes by default and the lookback overlap
is 1 hour; dedupe makes the overlap safe. **The lag is the point of
this poller: agent-level App Insights telemetry arrives minutes
after the conversation, and the environment-level export (preview,
Managed Environments only) can take up to 24 hours.** Every event
carries `sourceTimestamp` and `ingestLagMs` so the delay is visible
in AAGATE.

## Behavior

- **Notify-only.** Telemetry sends run on a background thread,
  failures are logged, and no adapter code ever raises into the host
  run — except to re-raise the tool's own exception (SK filter, AF
  middleware), which is the tool's failure, not telemetry's.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **Joining.** SK/AF calls are joined by a synthetic call id
  (`sk-call-<n>`, shared by the invocation and decision from the
  same filter call — Semantic Kernel has no per-call id). Foundry
  calls are joined by the tool call id from the step. Copilot calls
  are joined by a synthetic id derived from
  conversation+tool+timestamp.
- **Foundry function results.** Run steps carry a function call's
  `name` and `arguments` but NOT its output (verified against the
  `RunStepFunctionToolCallDetails` model), so a function decision's
  `result` is `"ok"` unless the step failed. Azure-function calls do
  carry an output and report it.
- **Offline examples.** `python/examples/offline_example.py` and
  `typescript/examples/offline-example.ts` drive the surfaces with
  fake inputs and print the events instead of POSTing them.

## Why no TypeScript for (a)

There is no official TypeScript SDK for either code-agent surface:
Semantic Kernel ships .NET, Python and Java (the npm
`semantic-kernel` package is an unofficial community port), and
Agent Framework is .NET and Python only. This adapter does not
invent a JS filter surface. The C# `IFunctionInvocationFilter`
(`OnFunctionInvocationAsync`) exists and maps the same way, but C#
is out of scope for this adapter.

## UNVERIFIED — what was NOT confirmed against a real account

- **Foundry streaming SSE tool-call event names.** A run created
  with `stream=true` returns SSE run events, but the exact event
  names were not verifiable without a live account, so this adapter
  polls the REST run-steps endpoint instead of guessing them.
- **Foundry Entra token scope.** `create_rest_fetcher` uses
  `DefaultAzureCredential().get_token("https://ai.azure.com/.default")`
  by default. That scope has not been confirmed against a live
  project — if the service rejects the token, the scope is the first
  thing to check. Pass your own `get_token` callable to override it.
- **Copilot Studio event names and `customDimensions` keys.** The
  default KQL and the row mapper are a starting point: the exact
  custom-event names and dimension keys for a tool call were not
  confirmed against a live agent. The mapper tries the documented
  candidates (`toolName` / `tool_name` / `actionName` /
  `action_name` / `tool` / `action` for the tool;
  `conversationId` / `conversation_id` / `ConversationId` for the
  conversation) and skips rows it cannot identify. Treat the first
  run as a calibration run and narrow the KQL to your agent's event
  names once you have seen them.
- **Copilot Studio environment-level export.** Preview, Managed
  Environments only, availability varies by rollout, up to 24h
  before data appears.
- **Dataverse.** Copilot Studio also writes transcripts to the
  Dataverse `conversationtranscript` table (30-day retention), but
  no transcript JSON schema was verified against a live environment,
  so no Dataverse parser is shipped here rather than a guessed one.
- **JS SDK `listRunSteps`.** The `@azure/ai-projects` JS SDK's
  `listRunSteps` has a reported bug raising `Unknown run step type:
  tool_calls` on runs that use Azure functions, and the 1.x
  `AgentsClient` no longer exposes `runs` / `run_steps` at all —
  which is why the TypeScript poller uses plain `fetch` against the
  REST endpoint.

## Verified (2026-11-28, against the installed packages)

- `semantic-kernel==1.47.0`: `FilterTypes.FUNCTION_INVOCATION`,
  `kernel.add_filter`, `FunctionInvocationContext` fields
  (`function` / `kernel` / `arguments` / `is_streaming` / `result`),
  and a real `Kernel` plugin invocation through the filter with a
  stub-free run (no model call — the plugin is invoked directly).
- `agent-framework-core==1.26.0`: `@function_middleware`, the
  zero-argument `next()` (verified the hard way — `next(context)`
  raises inside the pipeline), `FunctionInvocationContext(function:
  FunctionTool, arguments: Mapping|BaseModel, result)`, `Agent(...,
  middleware=[...])`, and a real `Agent` run with a stub
  `BaseChatClient` + `FunctionInvocationLayer` mixin returning a
  scripted function call then a final answer. `ChatAgent` from the
  1.0 docs no longer exists in 1.26.0 — the agent class is `Agent`.
- `azure-ai-agents==1.2.0b6`: recorded run-step JSON parses through
  the real `RunStep` model (types `tool_calls` /
  `message_creation`, statuses `in_progress` / `completed` /
  `failed`, tool-call types `function` / `code_interpreter` /
  `file_search` / `bing_grounding` / `mcp` / `azure_function`),
  `RunStepFunctionToolCallDetails` carries only `name` +
  `arguments` (no output), `file_search` is an empty object
  ("for now").
- `azure-monitor-query==2.0.0`: `LogsQueryClient.query_workspace`
  signature and the `LogsQueryResult` table/column/row shape.
- `azure-ai-projects==1.0.0` + `azure-ai-agents==1.2.0b6`: the 1.x
  `AgentsClient` exposes no `runs` / `run_steps` methods — the
  docs' `project_client.agents.run_steps.list(...)` form does not
  exist in the installed SDK, which is why the poller uses REST.
- `@azure/ai-projects@2.11.0` / `@azure/identity@4.14.1` exist on
  npm; the TS pollers do not depend on them.
