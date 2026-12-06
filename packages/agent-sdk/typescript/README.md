# AAGATE Agent SDK — TypeScript

Register an agent with AAGATE and send it telemetry, in about 20 lines.
One HTTP request per call to the existing `/api/ans` and `/api/telemetry`
routes. No dependencies: the SDK uses the global `fetch`.

## Install

Copy `src/index.ts` into your project, or import it from this package:

```ts
import { AagateClient } from "@aagate/agent-sdk";
```

## Quickstart

See [`examples/quickstart.ts`](examples/quickstart.ts) — about 20 lines:

```ts
import { AagateClient } from "../src/index.ts";

const client = new AagateClient({ baseUrl: "http://localhost:9002" });

const { agentId, dashboardUrl } = await client.register({
  name: "Report Summarizer",
  model: "Gemini 2.0-Flash",
  version: "1.0.0",
  capabilities: ["summarize"],
});

console.log(`Agent id: ${agentId}`);
console.log(`Dashboard: ${dashboardUrl}`);

const stopHeartbeat = client.startHeartbeat(); // every 60s

await client.reportToolCall({
  tool: "summarize",
  target: "https://example.com/report",
  result: "ok",
});

await client.reportEvent({
  type: "anomaly",
  severity: "Low",
  message: "First run completed without errors.",
});
```

Run it with Node 20+ (type stripping) or `tsx`:

```sh
AAGATE_URL=http://localhost:9002 node --experimental-strip-types examples/quickstart.ts
```

`register()` prints the agent id and the dashboard link. `startHeartbeat()`
sends `agent.heartbeat` every 60 seconds; it never starts on import —
call it explicitly, and call the returned function to stop it.

## API

- `register({ name, model, version, capabilities, publicKey? })` —
  POST `/api/ans`. Returns `{ agentId, dashboardUrl, did, spiffeId }`.
  Without a public key a clearly-labelled demo placeholder is used;
  identity proofing is deferred, so do not use that for a production agent.
- `heartbeat(message?)` — POST `/api/telemetry`, event `agent.heartbeat`,
  payload `{ agentId, message, level: "INFO" }`.
- `startHeartbeat(intervalMs = 60000)` — interval helper, returns a stop function.
- `reportToolCall({ tool, target, result })` — POST `/api/telemetry`,
  event `tool.invocation`, payload `{ agentId, tool, target, result, message, level }`.
- `reportEvent({ type, severity, message })` — POST `/api/telemetry`,
  event `agent.anomaly.detected` (`type: "anomaly"`) or `policy.violation`
  (`type: "policy-violation"`), payload `{ agentId, severity, message, level }`.

The payload builders (`buildRegistrationPayload`, `buildHeartbeatEvent`,
`buildToolCallEvent`, `buildReportEvent`) are pure functions, exported for
testing without a network.
