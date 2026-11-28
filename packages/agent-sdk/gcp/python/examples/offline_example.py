"""Offline example: drive the AAGATE GCP callbacks with fake ADK
inputs. No GCP account, no model API key, no AAGATE server — the sink
just prints the telemetry events the callbacks would have POSTed.

Run from packages/agent-sdk/gcp/python:

    python3 examples/offline_example.py
"""

import asyncio
import json
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_gcp.aagate_callbacks import AagateCallbackState  # noqa: E402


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


def tool(name):
    return SimpleNamespace(name=name)


def tool_context(function_call_id):
    return SimpleNamespace(function_call_id=function_call_id)


def callback_context(invocation_id="inv-offline", agent_name="WeatherAgent"):
    return SimpleNamespace(
        invocation_id=invocation_id,
        agent_name=agent_name,
        session=SimpleNamespace(id="session-offline"),
    )


async def main():
    state = AagateCallbackState(
        "http://localhost:9002", name="Offline Demo Agent", sink=PrintSink()
    )

    # Run start: registers the agent and sends a "Run started." heartbeat.
    await state.on_before_agent(callback_context())
    await state.flush()

    # A successful get_weather call: invocation joined to its decision
    # by function_call_id "call_1".
    await state.on_before_tool(
        tool("get_weather"), {"city": "Paris"}, tool_context("call_1")
    )
    await state.on_after_tool(
        tool("get_weather"),
        {"city": "Paris"},
        tool_context("call_1"),
        {"result": "sunny in Paris"},
    )

    # A failing call: after_tool never runs when a tool raises, so the
    # on_tool_error callback is what records the decision.
    await state.on_before_tool(
        tool("get_weather"), {"city": "Nowhere"}, tool_context("call_2")
    )
    await state.on_tool_error(
        tool("get_weather"),
        {"city": "Nowhere"},
        tool_context("call_2"),
        RuntimeError("weather service down"),
    )

    # An MCP tool is reported verbatim as its tool name.
    await state.on_before_tool(
        tool("github__search_repositories"),
        {"query": "aagate"},
        tool_context("call_3"),
    )
    await state.on_after_tool(
        tool("github__search_repositories"),
        {"query": "aagate"},
        tool_context("call_3"),
        {"result": "[]"},
    )

    await state.on_after_agent(callback_context())
    await state.flush()
    print("\nEvents above were printed, not sent.")


if __name__ == "__main__":
    asyncio.run(main())
