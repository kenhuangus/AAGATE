# AAGATE adapter for the OpenAI Agents SDK — TypeScript

Reports an OpenAI Agents run to AAGATE as telemetry, with no changes to
agent code: register the agent, report tool calls and decisions,
handoffs, and hosted-tool calls, and synthesize a heartbeat while a run
is active. One `TracingProcessor`, wired in with `addTraceProcessor()`.

## Install

`@openai/agents` is a **peer dependency** of this package — install it in
your own project. Nothing else in the AAGATE repo depends on it, and the
Next.js app never bundles it.

```sh
npm install @openai/agents
```

## Quickstart

```ts
import { AagateClient } from "@aagate/agent-sdk";
import { installAagateTracingForClient } from "@aagate/agent-sdk-openai";

// Point this at your running AAGATE dashboard.
const client = new AagateClient({ baseUrl: "http://localhost:9002" });

// One call: registers the processor with the SDK's global trace provider.
// The agent registers itself (by name) on its first run.
const processor = await installAagateTracingForClient(client, {
  model: "gpt-4.1",
  version: "1.0.0",
});

const result = await runner.run(agent, "What is the weather in Paris?");

// When the process exits, stop the heartbeat timers and flush sends.
await processor.shutdown();
```

Or wire the processor yourself:

```ts
import { addTraceProcessor } from "@openai/agents";
import { AagateTracingProcessor, createSink } from "@aagate/agent-sdk-openai";

const processor = new AagateTracingProcessor(createSink("http://localhost:9002"), {
  model: "gpt-4.1",
  version: "1.0.0",
});
addTraceProcessor(processor);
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

Notes on the mapping, all verified against `@openai/agents` 0.22.0:

- **No stable agent id.** Agent spans carry a name but no id and no
  model, so the adapter registers by name + the configured model/version
  and dedupes by name. A second run of the same agent name in the same
  process reuses the first registration. Telemetry is attributed to the
  agent whose span is on top of the stack when the event fires.
- **No heartbeat on the platform.** The adapter starts a heartbeat timer
  on agent-span start and stops it on agent-span end (default every
  60,000 ms, like the core SDK; pass `heartbeatIntervalMs` to change it).
- **Hosted tools have no span of their own.** Web search, file search,
  and code interpreter run server-side; they appear only as output items
  inside the `response` span of the model call that produced them. The
  adapter reads them out of that span. (With a `ScriptedModel` no
  response span is emitted at all — see the tests for how that case is
  covered.)
- **Capabilities:** the agent span's tool list is empty at span *start*
  (the SDK fills it in at span end), so registration usually records no
  capabilities from the span. Pass `capabilities` in the options if you
  want them recorded.
- **Handoffs** are reported through the anomaly channel at Low severity
  because the telemetry surface has no dedicated handoff event type.
  They show up on the dashboard; they are not policy violations.
- **Notify-only.** The processor never throws into a run and never
  blocks a tool call. A failed registration or telemetry POST is reported
  through `onError` (default: `console.error`) and the run continues.

## Offline demo

No API key, no dashboard — a `ScriptedModel` run against a logging sink:

```sh
npm run example
```

## Tests

Offline, no API key. `ScriptedModel` from `@openai/agents/testing`
drives real `Runner` runs; the pure span mapping is tested with plain
span-data objects.

```sh
npm test
```

Note: the platform SDK disables tracing when `NODE_ENV=test`, so the
integration tests call `setTracingDisabled(false)` first.
