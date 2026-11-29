# Baseline Profiler

The profiler at `/baselines` learns a per-agent baseline from the
telemetry stream and flags later activity that drifts from it. Detection
is deterministic (`src/lib/baselines.ts`). No LLM or model call runs in
the detection path, and no z-scores, p-values, or calibrated
probabilities are computed anywhere.

## Thresholds

| Rule | Threshold | Severity |
| --- | --- | --- |
| Minimum sample | First **20** tool-call events per agent form the baseline; below 20 the agent shows "learning — N events so far" and produces no drift flags | — |
| New tool | A tool not in the baseline set | high |
| Frequency spike | Per-tool rate in the recent 1-hour window is **more than 3x** its baseline per-hour rate **and at least 5 calls** in that recent hour; both conditions are required | medium |
| New target | A target whose normalized pattern matches no baseline pattern for that (known) tool | medium |
| Out-of-hours | Activity in a UTC hour with zero baseline events; only active when the baseline covers **at least 4 distinct UTC hours**, otherwise no flag | low |

The baseline per-hour rate is the per-tool count divided by the baseline
window span in hours, with a 1-hour floor: a baseline that spans 30
minutes counts its calls against 1 hour, so a short, dense baseline does
not produce an inflated rate. The recent 1-hour window is anchored at the
agent's latest post-baseline event, so the check is deterministic on the
stored stream and does not depend on wall-clock time.

## Target patterns

A target pattern strips the variable parts of a target before comparison,
so a known tool called with a new but similar target does NOT flag:

- URL targets (`http://` / `https://`): the pattern is the scheme plus the
  lowercased host only. Path, query, and port are dropped, so
  `https://api.example.com/v1/users/123` and
  `https://api.example.com/v2/orders/9` share the pattern
  `https://api.example.com`.
- Other targets: UUIDs are replaced with `*`, runs of 8 or more hex
  characters are replaced with `*`, and standalone numbers are replaced
  with `*`. `/data/users/123/profile` and `/data/users/456/profile` share
  the pattern `/data/users/*/profile`.
- A target that is a JSON object string: the `url`, `target`, `path`, or
  `file` field is used when present (first one found, in that order);
  otherwise the raw string is normalized as above.

A new-target flag fires only when the normalized pattern matches NO
previously seen pattern for that tool. Drift is de-duplicated: one flag
per (agent, kind, tool, detail key) — the first offending event for a new
tool, target pattern, or hour, and one spike flag per tool.

## What is learned

Per agent, from its first 20 `tool.invocation` / `tool.decision` events:
the tool set, per-tool call counts and per-hour rate over the baseline
window, the set of target patterns seen per tool, and the set of UTC hours
with baseline activity. Everything after the baseline window is evaluated
for drift. The tool name comes from `payload.tool` (a string or `{name}`)
or from `payload.action`, the same way `getToolName` in
`src/lib/telemetry-analysis.ts` reads it; the target comes from
`payload.target`, `payload.tool.target`, or `payload.targetUrl`.

## What is NOT covered

- Latency, token-usage, and error-rate z-scores are NOT implemented.
  Telemetry events carry no latency or token fields, so there is nothing
  to score that way; none were invented. The free-model proposal in
  `~/workspace/aagate-openrouter-10-improvements-2026-11-28.md` item #5
  (rolling z-scores, >3σ, "p-value < 0.001") was not followed for this
  reason.
- This profiler is different from the `baselineScore` in
  `src/lib/telemetry-analysis.ts`. That score is a weighted event-count
  heuristic capped at 100, not a learned baseline; nothing here reuses
  or contradicts it.
- This profiler is different from the Genkit AI form analyzer at
  `/anomaly-detection`, which needs manual input. The profiler learns
  from the stream on its own.
- Tool calls that never reach the telemetry stream are invisible to the
  profiler. Direct LLM prompts that are never emitted as telemetry events
  are not profiled, and neither is anything an adapter or gateway fails
  to publish.
- A flag is a lead for review, not a verdict. A new tool can be a
  legitimate new capability, and a frequency spike can be a legitimate
  busy hour. That is what "accept as new normal" is for.
- An accepted spike stays accepted for that tool even if the rate climbs
  further afterwards: acceptance covers the tool's spike signature, and
  only an operator can accept it.

## Persistence limits

- Telemetry, baselines, flags, acknowledgements, and accepted signatures
  all live in memory on `globalThis` for the lifetime of the server
  process. A restart loses the telemetry and resets learning: every agent
  starts again from its first 20 tool-call events, and accepted drift
  returns if the same telemetry is re-ingested.
- Flag ids are stable within a process: telemetry events carry no
  eventId, so a flag id is the sha256 of timestamp + agentId + drift kind
  + tool + detail. The same drift re-scanned produces the same id, so an
  acknowledgement recorded against an id stays attached to that flag.

## Actions

- **Acknowledge** marks the flag reviewed; it stays listed as
  acknowledged, with an optional reason.
- **Create incident** creates an incident of type `baseline-drift` with
  the flag evidence in its summary and evidence fields. Severity is
  mapped from the drift severity (high → High, medium → Medium,
  low → Low).
- **Accept as new normal** records the drift signature (agentId + kind +
  tool + detail key) as accepted. It is an explicit operator action only,
  never automatic, and the same drift re-scanned no longer flags.
  Accepting removes the flag from the list; acknowledging keeps it listed.
