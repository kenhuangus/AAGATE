# AAGATE Anthropic Adapter — TypeScript

Report a Claude Code session to AAGATE as telemetry, via the Claude Agent
SDK's hooks. One `HookMatcher('*')` per event:

| Hook event         | AAGATE telemetry                                             |
| ------------------ | ------------------------------------------------------------ |
| `SessionStart`     | `register()` once per `session_id` (fresh agent id per session) |
| `PreToolUse`       | `tool.invocation`, keyed by `tool_use_id`                    |
| `PostToolUse`      | `tool.decision`, joined to the invocation by `tool_use_id`   |
| `PostToolUseFailure` | `tool.decision` with the failure (`PostToolUse` never fires on failures) |
| `Stop`             | `agent.heartbeat` ("Turn complete.")                         |
| `SessionEnd`       | `agent.heartbeat` ("Session ended: …")                       |

MCP tools arrive as ordinary tool names (`mcp__server__tool`) and are
reported verbatim. They are NOT routed through AAGATE's tool-gateway: the
gateway is an HTTP proxy, MCP is JSON-RPC with a handshake — that is a
separate feature.

## Install

`@anthropic-ai/claude-agent-sdk` is an optional peer dependency of this
package, not a forced install for the whole repo. Install it only where
you run Claude Code:

```sh
npm install @anthropic-ai/claude-agent-sdk
```

The Next.js app never bundles it: the SDK is `import type`d only and
lazy-imported inside `runClaudeWithAagate`.

## Quickstart

```ts
import { runClaudeWithAagate } from "@aagate/anthropic-adapter";

for await (const message of runClaudeWithAagate("Summarize this repo.", {
  baseUrl: "http://localhost:9002",
  name: "Claude Code",
})) {
  // ... handle SDK messages
}
```

Or attach the hooks to your own `query()` call:

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { aagateHooks } from "@aagate/anthropic-adapter";

const { hooks, state } = aagateHooks({ baseUrl: "http://localhost:9002" });
try {
  for await (const message of query({
    prompt: "Summarize this repo.",
    options: {
      // env REPLACES the child process environment: always spread
      // process.env or the CLI loses PATH, HOME, and its API key.
      env: { ...process.env },
      hooks,
    },
  })) {
    // ... handle SDK messages
  }
} finally {
  await state.flush();
}
```

## Behavior

- **Non-blocking.** Hook callbacks never await the telemetry POST; sends
  are fire-and-forget, failures are logged, and a callback never throws.
  A failed telemetry POST cannot fail a tool call.
- **Registration gating.** Telemetry sends wait for `register()` to
  resolve so every event carries the registered agent id. If registration
  fails, events are dropped with a log.
- **No stable agent id.** Each session registers a fresh agent; the name
  is set in code (`name`, default `"Claude Code"`).
- **Joining.** `PostToolUse` / `PostToolUseFailure` look up the
  `PreToolUse` record by `tool_use_id`; if it is missing (e.g. the session
  resumed mid-call) the decision is still emitted from the hook input.
- **Offline example.** `typescript/examples/offline-example.ts` drives the
  hooks with fake inputs and prints the events instead of POSTing them.
  No CLI, no API key, no server:

```sh
npm run example:offline
```

## API

- `aagateHooks({ baseUrl, name?, model?, version?, capabilities?, env?, sink?, onError? })` —
  returns `{ hooks, state }`. `hooks` is the SDK hooks record;
  `state.flush()` awaits in-flight telemetry.
- `runClaudeWithAagate(prompt, options)` — one session with hooks
  attached, yielding SDK messages. `options.env` is merged over
  `process.env`.
- `buildToolDecisionEvent(agentId, { toolUseId, tool, target, result, success, error?, durationMs? })` —
  pure `tool.decision` builder, same payload shape as `tool.invocation`.
- `describeToolTarget(tool, input)` — pure target derivation from tool
  input (`file_path`, `command`, `url`, …).
- `mergeCliEnv(extra?)` — pure `{ ...process.env, ...extra }` for the
  CLI child process environment.

## Tests

Covered by the repo's root test run (`npm test` from the repo root):
PreToolUse → invocation, PostToolUse → joined decision, PostToolUseFailure
→ decision with the error, `mcp__` names verbatim, SessionStart →
register once per session, SessionEnd → final heartbeat, and telemetry
failures never throwing out of a hook. Offline, no API key.
