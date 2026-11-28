import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_sdk import AagateClient

# Point this at your running AAGATE dashboard.
client = AagateClient(os.environ.get("AAGATE_URL", "http://localhost:9002"))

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

print("Heartbeat running every 60s. Press Ctrl+C to stop.")
try:
    import time

    while True:
        time.sleep(3600)
except KeyboardInterrupt:
    stop_heartbeat()
