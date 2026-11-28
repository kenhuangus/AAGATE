# AAGATE AWS Adapter — TypeScript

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
and yields every stream event unchanged, so existing
`for await (const event of response.completion)` code works untouched.

## Install

`@aws-sdk/client-bedrock-agent-runtime` and `@strands-agents/sdk`
are optional peer dependencies of this package, not forced installs
for the whole repo. Install only the one you run. The versions are
PINNED — trace shapes and hook events are verified against exactly
these releases (verified 2026-11-28):

```sh
npm install @aws-sdk/client-bedrock-agent-runtime@3.1179.0 @strands-agents/sdk@1.27.0
# or: npm install  (from packages/agent-sdk/aws)
```

The Next.js app never bundles them: the AWS SDK types are `import
type`d only and `InvokeAgentCommand` is lazy-imported inside
`runBedrockWithAagate`; the Strands event classes are lazy-imported
inside `attach`.

## Quickstart — Bedrock

```ts
import { BedrockAgentRuntimeClient } from "@aws-sdk/client-bedrock-agent-runtime";
import { runBedrockWithAagate } from "@aagate/aws-adapter";

const client = new BedrockAgentRuntimeClient({ region: "us-east-1" });
const decoder = new TextDecoder();
let text = "";
for await (const event of runBedrockWithAagate(
  client,
  "AGENT123",
  "TSTALIASID",
  "session-1",
  "What is the weather in Paris?",
  "http://localhost:9002",
)) {
  if (event.chunk?.bytes) text += decoder.decode(event.chunk.bytes);
}
console.log(text);
```

Pass `name: "WeatherAgent"` in the options for a friendlier
registered name: the SDK's `TracePart` type has no `agentName`
member, so live runs register under `bedrock-agent-<agentId>` by
default. Pass your own `tracer` in the options to reuse one tracer
across turns of a session.

## Quickstart — Strands

Unlike the Python SDK, the TypeScript SDK takes no `hooks` option on
the `Agent` constructor — hooks attach with
`agent.addHook(EventClass, callback)`, and `aagateHooks()` returns an
`attach(agent)` helper that does that for all four events:

```ts
import { Agent, tool } from "@strands-agents/sdk";
import { BedrockModel } from "@strands-agents/sdk/models/bedrock";
import { z } from "zod";
import { aagateHooks } from "@aagate/aws-adapter";

const { state, attach } = aagateHooks({
  baseUrl: "http://localhost:9002",
  name: "WeatherAgent",
  model: "anthropic.claude-3-5-sonnet-20241022-v2:0",
});
const agent = new Agent({
  name: "WeatherAgent",
  model: new BedrockModel({
    modelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
    region: "us-east-1",
  }),
  tools: [
    tool({
      name: "get_weather",
      description: "Returns the current weather for a city.",
      inputSchema: z.object({
        city: z.string().describe('City name, e.g. "Paris".'),
      }),
      callback: ({ city }: { city: string }) => `sunny in ${city}`,
    }),
  ],
});
await attach(agent);
try {
  const result = await agent.invoke("What is the weather in Paris?");
  console.log(result.lastMessage);
} finally {
  await state.flush();
}
```

Any Strands model works — an Ollama model runs fully locally with no
AWS account. Strands' own hooks were verified against a real install
in this adapter's real-wiring tests (a real `Agent` with a stub
model); Ollama itself was not run here.

## Behavior

- **Notify-only.** The wrapper yields stream events unchanged and
  the hooks return `undefined`, so the agent run is never blocked,
  failed, or cancelled by telemetry. Telemetry sends run on a
  background promise chain, failures are logged, and a hook never
  throws. A failure of the `send` itself still propagates — that is
  the host run's own failure, not telemetry's.
- **Registration gating.** Telemetry sends are queued behind
  `register()`, so every event carries the registered agent id. If
  registration fails, events are dropped with a log.
- **Joining.** Bedrock observations look up the invocation by
  `traceId`; without one the decision falls back to the most recently
  started call still open. Strands decisions look up by `toolUseId`,
  falling back to the most recent pending record for the same tool.
- **Error reporting.** A Bedrock `failureTrace` with a pending call
  reports a failed decision; without one it reports an anomaly. A
  Strands tool error, or a result with `status === "error"`, reports
  a failed decision. A guardrail `INTERVENED` action reports a
  `policy.violation`.
- **Offline example.** `examples/offline-example.ts` drives the
  wrapper with a recorded stream and the hooks with fake events and
  prints the events instead of POSTing them. No AWS account, no model
  key, no server:

```sh
npm run example:offline   # from packages/agent-sdk/aws
```

## AgentCore

No separate adapter: deployed AgentCore agents flow through
AAGATE's OTLP receiver (`POST /api/otel/v1/traces`) — see the
adapter-root README for the Collector bridge (OTel exporters speak
OTLP/proto; AAGATE accepts OTLP/JSON only). The same OTLP route is
the alternative for Strands (`StrandsTelemetry().setupOtlpExporter()`),
which also exports OTLP/proto and needs the same bridge.

## API

- `runBedrockWithAagate(client, agentId, agentAliasId, sessionId, inputText, baseUrl, options?)` —
  async generator yielding the raw stream events unchanged; always
  passes `enableTrace: true`. `options` may carry `name`, `model`,
  `version`, `capabilities`, `heartbeatIntervalMs`, `sessionState`,
  `streamingConfigurations`, `tracer`, `sink`, `onError`.
- `AagateBedrockTracer(config)` — `processEvent(event)` /
  `processTracePart(tracePart)` / `wrapCompletion(completion)`
  (yields events unchanged, final heartbeat on stream end) /
  `finish()` / `flush()`.
- `describeInvocation(invocationInput)` — pure `{tool, target, extra}`
  for an `invocationInput`.
- `describeObservation(observation)` — pure `{tool, result, success,
  error?}` for an `observation`.
- `aagateHooks(config)` — returns `{state, attach}`; `await
  attach(agent)` registers all four hooks on the agent, `await
  state.flush()` on shutdown.
- `AagateStrandsState(config)` — `onBeforeInvocation` /
  `onAfterInvocation` / `onBeforeToolCall` / `onAfterToolCall`, each
  returning `void` and never throwing.
- `describeToolResult(result, error)` — pure `{result, success,
  error?}` for an `AfterToolCallEvent`.
- `buildToolDecisionEvent(agentId, input)` — pure `tool.decision`
  builder, same payload shape as `tool.invocation`.
- `describeToolTarget(tool, args)` — pure target derivation from tool
  args (`city`, `file_path`, `command`, `url`, …).

## Tests

Root Vitest; the real-wiring tests dynamically import the AWS SDKs
and skip when they are not installed:

```sh
npm test   # from the repo root
```

The adapter typechecks with its own config once its SDKs are
installed (the root `tsconfig.json` excludes the adapter trees):

```sh
npm run typecheck   # from packages/agent-sdk/aws
```

The real-wiring tests cover: a real `InvokeAgentCommand` built with
`enableTrace: true` sent through a fake client, driving the tracer;
and a real Strands `Agent` with a stub `Model` (scripted tool-call
then text response, plus a failing tool). The unit tests cover the
same ground as the Python suite: invocation/decision joining by
`traceId` / `toolUseId` incl. the missing-id fallback,
code-interpreter and collaborator calls, failure traces with and
without a pending call, guardrail intervention, rationale/model
events ignored, malformed events and telemetry failures never
throwing.
