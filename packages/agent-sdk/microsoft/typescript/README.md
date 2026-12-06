# AAGATE Microsoft Adapter — TypeScript

Report Microsoft agent activity to AAGATE as telemetry. Two of the
three Microsoft surfaces have a real TypeScript surface — the
Foundry run-steps poller and the Copilot Studio Application Insights
poller, both over plain `fetch` against documented REST endpoints:

| Surface | Mechanism | AAGATE telemetry |
| ------- | --------- | ---------------- |
| Azure AI Agent Service (Foundry) | Poll run steps via the REST endpoint | First sight of a tool call in a step → `tool.invocation`, keyed by the tool call id; step terminal → `tool.decision` |
| Copilot Studio | Poll Application Insights `customEvents` with KQL over the Log Analytics REST query API | One row → `tool.invocation` + `tool.decision` as a post-hoc pair, with `sourceTimestamp` and `ingestLagMs` on both events |

The third surface — Semantic Kernel filters / Agent Framework
middleware — has NO official TypeScript SDK (Semantic Kernel ships
.NET, Python and Java; the npm `semantic-kernel` package is an
unofficial community port; Agent Framework is .NET and Python only),
so it is Python-only in this adapter. This adapter does not invent a
JS filter surface.

## Install

`@azure/identity` is an optional peer dependency, used only to mint
tokens for the quickstarts. Install it only where you run them:

```sh
npm install @azure/identity
```

## Quickstart — Foundry run-steps polling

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

The poller talks to the documented REST endpoint
(`GET .../threads/{thread_id}/runs/{run_id}/steps?api-version=v1`),
not the streaming SSE feed and not the `@azure/ai-projects` JS SDK:
the exact SSE tool-call event names were NOT verifiable without a
live account, the JS SDK's `listRunSteps` has a reported bug raising
`Unknown run step type: tool_calls` on runs that use Azure functions,
and the 1.x `AgentsClient` no longer exposes `runs` / `run_steps` at
all. Polling is post-hoc and idempotent — a tool call id seen in an
earlier poll is never reported twice, and an `in_progress` step
yields an invocation now and its decision on a later poll.

## Quickstart — Copilot Studio App Insights polling

```ts
import { DefaultAzureCredential } from "@azure/identity";
import { CopilotPoller, createLogAnalyticsQueryFn } from "./src/copilot.ts";

const credential = new DefaultAzureCredential();
const queryFn = createLogAnalyticsQueryFn({
  workspaceId: "<app-insights-workspace-id>",
  getToken: async () => (await credential.getToken("https://api.loganalytics.io/.default")).token,
});
const poller = new CopilotPoller({
  baseUrl: "http://localhost:9002",
  queryFn,
  workspaceId: "<app-insights-workspace-id>",
  name: "Support Agent",
});
await poller.pollOnce();          // one KQL query, reports new tool calls
const stop = poller.pollLoop();   // or poll every 5 minutes until stop() is called
```

**Lag is the point of this poller.** Agent-level App Insights
telemetry arrives minutes after the conversation; the
environment-level export (preview, Managed Environments only) can
take up to 24 hours. The poll interval is 5 minutes by default with
a 1-hour lookback overlap; dedupe makes the overlap safe. Every
event carries `sourceTimestamp` and `ingestLagMs`.

## Behavior

- **Notify-only.** A fetch/query failure is logged and yields zero
  counts, never a throw into the caller's run loop.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id.
- **Joining.** Foundry calls are joined by the tool call id from
  the step. Copilot calls are joined by a synthetic id derived from
  conversation+tool+timestamp.
- **Foundry function results.** Run steps carry a function call's
  `name` and `arguments` but NOT its output, so a function
  decision's `result` is `"ok"` unless the step failed.
  Azure-function calls do carry an output and report it.
- **Offline example.** `examples/offline-example.ts` drives both
  pollers with fake fetchers and prints the events instead of
  POSTing them (`npm run example:offline`).

## UNVERIFIED — what was NOT confirmed against a real account

- **Foundry streaming SSE tool-call event names** — not verified;
  the adapter polls REST run steps instead of guessing them.
- **Foundry Entra token scope** — `https://ai.azure.com/.default`
  has not been confirmed against a live project; pass your own
  `getToken` callable to override it. (The Log Analytics scope
  `https://api.loganalytics.io/.default` above is likewise
  unconfirmed against a live workspace.)
- **Copilot Studio event names and `customDimensions` keys** — the
  default KQL and row mapper are a starting point; treat the first
  run as a calibration run.
- **Copilot Studio environment-level export** — preview, Managed
  Environments only, up to 24h before data appears.
- **Dataverse** — no transcript JSON schema was verified, so no
  Dataverse parser is shipped rather than a guessed one.

See the adapter-level `README.md` (`packages/agent-sdk/microsoft/`)
for the full verified/UNVERIFIED record.
