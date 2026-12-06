# AAGATE adapter for the OpenAI Agents SDK

Reports an OpenAI Agents run to AAGATE as telemetry, with no changes to
agent code: register the agent, report tool calls and decisions,
handoffs, and hosted-tool calls, and synthesize a heartbeat while a run
is active. One `TracingProcessor`, wired in with `addTraceProcessor()` /
`add_trace_processor()`.

Available in both languages, same mapping:

- [`typescript/`](typescript/) — TypeScript, `@openai/agents` as a peer
  dependency. Tests: `npm test` (Vitest, offline, `ScriptedModel`).
- [`python/`](python/) — Python, `openai-agents` as an optional
  dependency. Tests: `python3 -m pytest tests/ -q` (offline, fake
  `Model`).

## What gets reported

| Platform event | AAGATE telemetry |
| --- | --- |
| Agent span start | `POST /api/ans` register (by name + model + version, deduped by name) + heartbeat starts |
| Agent span end | Heartbeat stops |
| Function span start | `tool.invocation` (`result: "started"`) |
| Function span end | `tool.decision` (`result` = tool output, or `error: <message>` with level `ERROR` when the span carries an error) |
| Handoff span end | Low-severity report event: `Handoff from <from> to <to>.` (`agent.anomaly.detected`) |
| Response span end, hosted-tool items | `tool.invocation` + `tool.decision` per item, tool name = item type (`web_search_call`, `file_search_call`, `code_interpreter_call`) |

Notes, verified against `@openai/agents` 0.22.0 and `openai-agents`
0.26.0:

- **No stable agent id** on the platform, so the adapter registers by
  name + configured model/version and dedupes by name.
- **No heartbeat on the platform**, so the adapter synthesizes one
  while a run is active (default every 60 s, like the core SDK).
- **Hosted tools have no span of their own.** Web search, file search,
  and code interpreter run server-side; they appear only as output items
  inside the `response` span of the model call that produced them. The
  adapter reads them out of that span.
- **Handoffs** are reported through the anomaly channel at Low severity
  because the telemetry surface has no dedicated handoff event type.
- **Notify-only.** The processor never throws into a run and never
  blocks a tool call. A failed registration or telemetry POST is
  reported through `onError` / `on_error` and the run continues.

See the per-language READMEs for the install, the copyable quickstart
snippet, the offline demo, and the language-specific quirks (the Python
SDK leaves a function span's input empty until the span ends; the
TypeScript SDK's `createResponseSpan` discards its options in 0.22.0).
