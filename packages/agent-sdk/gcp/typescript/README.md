# AAGATE GCP Adapter — TypeScript

Report an ADK agent run to AAGATE as telemetry, via ADK
`beforeTool` / `afterTool` callbacks. One callback per event:

| ADK callback            | AAGATE telemetry                                              |
| ----------------------- | ------------------------------------------------------------- |
| `beforeAgentCallback`   | `register()` once per `invocationId`, then a "Run started." `agent.heartbeat`; re-sent every 60 s while the run is active |
| `beforeToolCallback`    | `tool.invocation`, keyed by `functionCallId`                 |
| `afterToolCallback`     | `tool.decision`, joined to the invocation by `functionCallId` |
| `afterAgentCallback`    | final `agent.heartbeat` ("Run finished.")                     |

There is no per-agent `onToolErrorCallback` in the TypeScript SDK
(only plugins have one). It is not needed: unlike Python, the
TypeScript tool runner catches a thrown tool error, turns it into an
`{error: message}` response, and still runs `afterToolCallback` — so
a failed call reaches `tool.decision` through `afterToolCallback`
with `response.error` set (verified against `@google/adk` 2.5.0).

MCP tools appear as ordinary ADK tools and are reported verbatim as
their tool names. They are NOT routed through AAGATE's tool-gateway:
the gateway is an HTTP proxy, MCP is JSON-RPC with a handshake — that
is a separate feature.

## Install

`@google/adk` is an optional peer dependency of this package, not a
forced install for the whole repo. Install it only where you run ADK.
The version is PINNED — ADK callback signatures differ across
versions, and this adapter is written and tested against exactly this
release (verified 2026-11-28):

```sh
npm install @google/adk@2.5.0
# or: npm install  (from packages/agent-sdk/gcp)
```

The Next.js app never bundles it: the SDK is `import type`d only and
lazy-imported inside `runAdkWithAagate`.

## Quickstart

```ts
import { LlmAgent, FunctionTool } from "@google/adk";
import { z } from "zod";
import { aagateCallbacks, runAdkWithAagate } from "@aagate/gcp-adapter";

const { callbacks, state } = aagateCallbacks({
  baseUrl: "http://localhost:9002",
  name: "WeatherAgent",
  model: "gemini-2.5-flash",
});

const agent = new LlmAgent({
  name: "WeatherAgent",
  model: "gemini-2.5-flash",
  tools: [
    new FunctionTool({
      name: "get_weather",
      description: "Returns the current weather for a city.",
      parameters: z.object({ city: z.string() }),
      execute: async ({ city }) => `sunny in ${city}`,
    }),
  ],
  ...callbacks, // before/after agent, before/after tool
});

for await (const event of runAdkWithAagate(
  agent,
  "What is the weather in Paris?",
  { state },
)) {
  // ... handle ADK events
}
```

Or attach the callbacks to your own `Runner`:

```ts
import { InMemoryRunner } from "@google/adk";
import { aagateCallbacks } from "@aagate/gcp-adapter";

const { callbacks, state } = aagateCallbacks({ baseUrl: "http://localhost:9002" });
const agent = new LlmAgent({ name: "WeatherAgent", model, tools, ...callbacks });
const runner = new InMemoryRunner({ agent });
try {
  for await (const event of runner.runEphemeral({
    userId: "user-1",
    newMessage: { role: "user", parts: [{ text: "..." }] },
  })) {
    // ... handle ADK events
  }
} finally {
  await state.flush();
}
```

## Behavior

- **Notify-only.** Every callback returns `undefined`, so ADK always
  proceeds with the tool call. Telemetry sends are fire-and-forget
  (the POST is never awaited on the callback's critical path),
  failures are logged, and a callback never throws. A failed telemetry
  POST cannot fail a tool call.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **No stable agent id.** Each run registers a fresh agent; the name
  is set in code (`name`, default `"ADK Agent"`).
- **Joining.** `afterTool` looks up the `beforeTool` record by
  `functionCallId`; if it is missing (e.g. the run resumed mid-call)
  the decision is still emitted from the callback input.
- **Error responses.** A tool result that carries an `error` key is
  reported as a failed decision — that is how the runner surfaces
  thrown tool errors.
- **Offline example.** `examples/offline-example.ts` drives the
  callbacks with fake inputs and prints the events instead of POSTing
  them. No GCP account, no model key, no server:

```sh
npm run example:offline   # from packages/agent-sdk/gcp
```

## Managed Agent Engine

No separate adapter: deployed Agent Engine agents flow through
AAGATE's OTLP receiver (`POST /api/otel/v1/traces`) — see the
adapter-root README for the Collector bridge (ADK exports OTLP/proto;
AAGATE accepts OTLP/JSON only).

## API

- `aagateCallbacks(config)` — returns `{ callbacks, state }`. Spread
  `callbacks` into the `LlmAgent` constructor. `await state.flush()`
  awaits in-flight telemetry.
- `runAdkWithAagate(agent, prompt, { state, userId })` — one turn with
  the callbacks attached, yielding ADK events.
- `buildToolDecisionEvent(agentId, input)` — pure `tool.decision`
  builder, same payload shape as `tool.invocation`.
- `describeToolTarget(tool, args)` — pure target derivation from tool
  args (`city`, `file_path`, `command`, `url`, …).

## Tests

Root Vitest (offline, no GCP account); the real-wiring tests
dynamically import `@google/adk` and skip when it is not installed,
driving a real `InMemoryRunner` with a stub `BaseLlm` model (scripted
function-call then text response, plus a failing tool):

```sh
npm test   # from the repo root
```

Typecheck with the adapter's own config (the root `tsconfig.json`
excludes the adapter trees):

```sh
npm run typecheck   # from packages/agent-sdk/gcp
```
