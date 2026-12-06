"""Offline example: drive all three Microsoft surfaces with fake
inputs. No Azure account, no model API key, no AAGATE server — the
sink just prints the telemetry events each surface would have POSTed.

Run from packages/agent-sdk/microsoft/python:

    python3 examples/offline_example.py
"""

import asyncio
import json
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_microsoft.copilot_poller import CopilotPoller  # noqa: E402
from aagate_microsoft.foundry_run_steps import (  # noqa: E402
    AagateFoundryPoller,
    parse_run_steps_response,
)
from aagate_microsoft.sk_filter import AagateFilterState  # noqa: E402


class PrintSink:
    def register(self, name, model="unknown", version="unknown", capabilities=None):
        print(f"register(name={name!r}, model={model!r}) called")
        return {
            "agent_id": "offline-demo-1",
            "dashboard_url": "http://localhost:9002/agent/offline-demo-1",
            "did": "did:aagate:offline-demo-1",
            "spiffe_id": "spiffe://aagate/offline-demo-1",
        }

    def send_telemetry_event(self, event):
        print(json.dumps(event))


def sk_context(plugin_name="tools", name="get_weather", arguments=None, result="sunny in Paris"):
    return SimpleNamespace(
        function=SimpleNamespace(plugin_name=plugin_name, name=name),
        arguments=dict(arguments or {"city": "Paris"}),
        result=SimpleNamespace(value=result),
        is_streaming=False,
    )


async def demo_sk_filter():
    print("\n=== (a) Semantic Kernel filter ===")
    state = AagateFilterState(
        "http://localhost:9002",
        name="Offline Demo Agent",
        sink=PrintSink(),
        heartbeat_interval_seconds=3600,
    )

    async def next_fn(ctx):
        ctx.result = SimpleNamespace(value="sunny in Paris")

    await state.sk_filter(sk_context(), next_fn)

    async def failing_next(ctx):
        raise RuntimeError("weather service down")

    try:
        await state.sk_filter(sk_context(arguments={"city": "Nowhere"}), failing_next)
    except RuntimeError:
        print("(tool error re-raised, as it should be)")

    state.finish_run()
    state.flush()


def demo_foundry_poller():
    print("\n=== (b) Foundry run-steps poller (recorded fixture) ===")
    fixture_path = os.path.join(
        os.path.dirname(__file__), "..", "tests", "fixtures", "run_steps_completed.json"
    )
    with open(fixture_path, encoding="utf-8") as handle:
        steps = parse_run_steps_response(json.load(handle))
    poller = AagateFoundryPoller(
        "http://localhost:9002",
        steps_fetcher=lambda thread_id, run_id: steps,
        name="Offline Demo Agent",
        sink=PrintSink(),
    )
    counts = poller.poll_run("thread_1", "run_1")
    poller.flush()
    print(f"(poll counts: {counts})")


class FakeLogsQueryClient:
    def __init__(self, rows):
        self.rows = rows

    def query_workspace(self, workspace_id, query, timespan=None):
        print(f"(KQL against workspace {workspace_id!r}, timespan {timespan})")
        columns = [SimpleNamespace(name=name) for name in ("timestamp", "name", "customDimensions")]
        table_rows = [[r["timestamp"], r["name"], r["customDimensions"]] for r in self.rows]
        return SimpleNamespace(tables=[SimpleNamespace(columns=columns, rows=table_rows)])


def demo_copilot_poller():
    print("\n=== (c) Copilot Studio App Insights poller (recorded rows) ===")
    print("(lag is the point here: these rows arrived minutes after the calls)")
    rows = [
        {
            "timestamp": "2026-11-28T21:00:00Z",
            "name": "ToolExecution",
            "customDimensions": {
                "conversationId": "conv-1",
                "toolName": "lookup_order",
                "target": "order-123",
                "result": "shipped",
                "success": True,
            },
        }
    ]
    poller = CopilotPoller(
        "http://localhost:9002",
        query_client=FakeLogsQueryClient(rows),
        workspace_id="ws-offline-demo",
        name="Offline Demo Agent",
        sink=PrintSink(),
    )
    print(f"(poll counts: {poller.poll_once()})")
    poller.flush()


async def main():
    await demo_sk_filter()
    demo_foundry_poller()
    demo_copilot_poller()
    print("\nEvents above were printed, not sent.")


if __name__ == "__main__":
    asyncio.run(main())
