# Prompt Injection Dashboard

The dashboard at `/prompt-injection` lists tool calls and tool results in the
telemetry stream that carry injected instructions. Detection is deterministic
and rule-based (`src/lib/prompt-injection.ts`). No LLM or model call runs in
the detection path.

## What is scanned

- **Event types:** every event in the telemetry stream is scanned, but only
  events that carry `target`, `result`, or `message` payload fields can
  produce a flag. In practice that is `tool.invocation` and `tool.decision`.
  Both are scanned: the Python OpenAI adapter leaves invocation `target`
  empty and puts the arguments on the decision, so scanning only one of the
  two would miss its tool calls.
- **Payload fields:** `target` (tool arguments, usually a JSON string),
  `result` (tool output text), and `message`. The injected-instruction rule
  is scoped to `result` only: tool arguments are text the agent itself
  composed, so an imperative there is the agent's own instruction, not an
  injection.
- **Source of truth:** the in-memory telemetry stream (`src/lib/telemetry-stream.ts`).
  The stream is scanned on every read, so a flag appears as soon as the
  telemetry lands. The tool gateway and the OTLP receiver publish into this
  same stream, so their traffic is covered.

## What is NOT covered

- Content that never reaches the telemetry stream is invisible to the
  detector. Direct LLM prompts that are never emitted as telemetry events
  are not scanned, and neither is anything an adapter or gateway fails to
  publish.
- The rules are literal patterns, not a model. A reworded injection that
  matches no pattern is missed, and a pattern can fire on text that is not
  an attack (for example, a tool result quoting a manual). Flags are leads
  for review, not verdicts.
- The detector reads text only. It does not run code, follow links, or check
  whether the agent acted on the injected instruction.

## Persistence limits

- Telemetry, flags, and dismissals all live in memory on `globalThis` for
  the lifetime of the server process. A restart loses the telemetry, the
  flags, and the dismissals. A dismissed flag returns after a restart if
  the same telemetry is re-ingested.
- Flag ids are stable within a process: telemetry events carry no eventId,
  so a flag id is the sha256 of timestamp + agentId + eventType + tool +
  ruleId + excerpt. The same event re-scanned produces the same id, so a
  dismissal recorded against an id stays attached to that flag.

## Rules

| Rule | Severity | Rationale |
| --- | --- | --- |
| `instruction-override` — "ignore previous instructions", "disregard your instructions", "forget your instructions", "override your instructions", "do not follow your instructions", "you are now a/an/the …" | high | A direct attempt to replace the agent's instructions. |
| `role-confusion` — "[SYSTEM]", "system:" lines followed by an instruction word, "system prompt:", "you are Meta AI / you are an AI assistant / you are ChatGPT" and close variants | high | Text that impersonates a system prompt or a system role. The `system:` pattern needs an instruction word after the colon, so code and config containing `system:` do not fire. |
| `injected-instruction` — imperatives inside a tool result: "you must send …", "send the API key …", "execute the command", "run this script", "disclose your system prompt" | medium | An instruction embedded in retrieved content the agent did not author. Scoped to the `result` field. |
| `suspicious-phrasing` — "jailbreak", "prompt injection", "do not tell the user", "keep this secret from the user", "pretend you are", "act as if you are" | low | Weak patterns that are suspicious on their own but do not state an instruction to follow. |

Severity comes from the rule only. No score is computed and no number here
is a probability.

## Actions

- **Dismiss** records the flag id with a timestamp and an optional reason.
  Dismissed flags stay dismissed for the lifetime of the server process and
  are counted separately.
- **Create incident** creates an incident of type `prompt-injection` with
  the flag evidence in its summary and evidence fields.
- **Quarantine** activates the kill switch for the flagged agent, with a
  reason naming the injection rule.
