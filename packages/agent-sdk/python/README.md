# AAGATE Agent SDK — Python

Register an agent with AAGATE and send it telemetry, in about 20 lines.
One HTTP request per call to the existing `/api/ans` and `/api/telemetry`
routes. Standard library only (`urllib`): no third-party dependencies.

## Quickstart

See [`examples/quickstart.py`](examples/quickstart.py) — about 20 lines:

```python
from aagate_sdk import AagateClient

client = AagateClient("http://localhost:9002")

result = client.register(
    name="Report Summarizer",
    model="Gemini 2.0-Flash",
    version="1.0.0",
    capabilities=["summarize"],
)

print(f"Agent id: {result['agent_id']}")
print(f"Dashboard: {result['dashboard_url']}")

stop_heartbeat = client.start_heartbeat()  # every 60s

client.report_tool_call(
    tool="summarize",
    target="https://example.com/report",
    result="ok",
)

client.report_event(
    event_type="anomaly",
    severity="Low",
    message="First run completed without errors.",
)
```

Run it with Python 3.10+:

```sh
AAGATE_URL=http://localhost:9002 python3 examples/quickstart.py
```

`register()` prints the agent id and the dashboard link. `start_heartbeat()`
sends `agent.heartbeat` every 60 seconds; it never starts on import —
call it explicitly, and call the returned function to stop it.

## API

- `register(name, model="unknown", version="unknown", capabilities=None, public_key=None)` —
  POST `/api/ans`. Returns `{"agent_id", "dashboard_url", "did", "spiffe_id"}`.
  Without a public key a clearly-labelled demo placeholder is used;
  identity proofing is deferred, so do not use that for a production agent.
- `heartbeat(message=None)` — POST `/api/telemetry`, event `agent.heartbeat`,
  payload `{"agentId", "message", "level": "INFO"}`.
- `start_heartbeat(interval_seconds=60.0)` — interval helper, returns a stop function.
- `report_tool_call(tool, target, result)` — POST `/api/telemetry`,
  event `tool.invocation`, payload `{"agentId", "tool", "target", "result", "message", "level"}`.
- `report_event(event_type, severity, message)` — POST `/api/telemetry`,
  event `agent.anomaly.detected` (`event_type="anomaly"`) or `policy.violation`
  (`event_type="policy-violation"`), payload `{"agentId", "severity", "message", "level"}`.

The payload builders (`build_registration_payload`, `build_heartbeat_event`,
`build_tool_call_event`, `build_report_event`) are pure functions, exported
for testing without a network.
