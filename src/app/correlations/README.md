# Cross-Agent Correlation

The page at `/correlations` scans the telemetry stream for two or more
agents that ran the same ordered tool sequence inside one 5-minute
window. A shared identical sequence across agents is the signal of a
coordinated attack: one agent running a sequence is ordinary work,
several agents running the same sequence at the same time is not.
Detection is deterministic (`src/lib/cross-agent-correlation.ts`). No
LLM or model call runs in the detection path, and no score or
probability is computed anywhere.

## Fingerprint

The fingerprint is the sha256 hash of the ordered tool sequence, the
tool names joined with `"\n"`. The hash is computed from the sequence,
never hardcoded. Order matters: the same tools in a different order
produce a different fingerprint and do not cluster. Only
`tool.invocation` / `tool.decision` events count, same as the baseline
profiler. The tool name comes from `payload.tool` (a string or `{name}`)
or from `payload.action`, and the agent id from `payload.agentId` (or
`payload.agent.id`), the same shapes `src/lib/baselines.ts` reads.

## Design decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Window | 5 minutes, anchored at the **latest tool-call event time** in the stream | Deterministic on the stored stream, not wall-clock — the same choice baselines.ts made for its recent window. Events older than the window drop out, so a cluster disappears once its events age out. |
| Minimum sequence length | **2 tools** | A single shared tool call is not a coordinated attack and would false-positive constantly — every agent calls `web_search`. Two or more identical tools in the same order is the minimum that means something. |
| Cluster id | `cc-` + sha256 of fingerprint + earliest firstSeen in the cluster (first 32 hex chars) | Re-scans produce the same id while the cluster is in the window, so an acknowledgement or dismissal recorded against an id stays attached. The id changes if the cluster's earliest event ages out, because the cluster is then a different set of events. |
| Severity | Fixed **high** for every cluster | Any multi-agent identical-sequence cluster is the threat. No score or probability is invented. |
| One alert per cluster | A cluster of 2, 3, or more agents produces exactly one alert, never one per agent | The alert is about the shared sequence, not about any single agent. |

## What is NOT covered

- A single agent running a long sequence never alerts, however
  unusual the sequence is. Correlation needs at least 2 agents.
- Sequences that differ by one tool, or the same tools in a different
  order, do not cluster. Near-matches are not flagged.
- Tool calls that never reach the telemetry stream are invisible to
  correlation. Direct LLM prompts that are never emitted as telemetry
  events are not correlated, and neither is anything an adapter or
  gateway fails to publish.
- A cluster is a lead for review, not a verdict. Agents given the same
  legitimate instructions run the same sequence; that is what
  "acknowledge" and "dismiss" are for.

## Persistence limits

- Telemetry, clusters, acknowledgements, and dismissals all live in
  memory on `globalThis` for the lifetime of the server process. A
  restart loses the telemetry and the operator state: clusters form
  again only if the same telemetry is re-ingested, and acknowledged or
  dismissed clusters return.
- Cluster ids are stable within a process: a cluster id is the sha256
  of fingerprint + earliest firstSeen. The same cluster re-scanned
  produces the same id, so an acknowledgement recorded against an id
  stays attached to that cluster.

## Actions

- **Acknowledge** marks the cluster reviewed; it stays listed as
  acknowledged, with an optional reason.
- **Create incident** creates an incident of type
  `cross-agent-correlation`, severity High, filed against the first
  agent in the cluster. The full agent list, fingerprint, and sequence
  are in the incident summary and evidence signals, because the cluster
  spans agents.
- **Dismiss** marks the cluster dismissed; it stays listed as dismissed,
  with an optional reason.
