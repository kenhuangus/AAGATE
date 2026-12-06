"""Offline example: drive the AAGATE AWS adapter with fake inputs.
No AWS account, no model key, no AAGATE server — the sink just prints
the telemetry events the adapter would have POSTed.

Run from packages/agent-sdk/aws/python:

    python3 examples/offline_example.py
"""

import asyncio
import json
import os
import sys
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_aws.bedrock_wrapper import (  # noqa: E402
    AagateBedrockTracer,
    run_bedrock_with_aagate,
)
from aagate_aws.strands_hooks import AagateStrandsState  # noqa: E402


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


class FakeBedrockClient:
    """A boto3 bedrock-agent-runtime client returning a recorded
    invoke_agent stream: one action-group call, one knowledge-base
    lookup, then the final answer."""

    def __init__(self):
        self.calls = []

    def invoke_agent(self, **kwargs):
        self.calls.append(kwargs)
        return {"completion": iter(self._stream()), "sessionId": "session-1"}

    def _stream(self):
        def trace_part(trace):
            return {
                "agentId": "AGENT123",
                "agentName": "WeatherAgent",
                "agentAliasId": "TSTALIASID",
                "agentVersion": "DRAFT",
                "sessionId": "session-1",
                "trace": trace,
            }

        yield {"chunk": {"bytes": b"The weather in Paris is "}}
        yield {"trace": trace_part({"orchestrationTrace": {"invocationInput": {
            "actionGroupInvocationInput": {
                "actionGroupName": "WeatherActions",
                "function": "getWeather",
                "parameters": [
                    {"name": "city", "type": "string", "value": "Paris"}
                ],
            },
            "traceId": "trace-1",
        }}})}
        yield {"trace": trace_part({"orchestrationTrace": {"observation": {
            "actionGroupInvocationOutput": {"text": "sunny in Paris"},
            "traceId": "trace-1",
        }}})}
        yield {"trace": trace_part({"orchestrationTrace": {"invocationInput": {
            "knowledgeBaseLookupInput": {
                "knowledgeBaseId": "KB123",
                "text": "rain in Paris",
            },
            "traceId": "trace-2",
        }}})}
        yield {"trace": trace_part({"orchestrationTrace": {"observation": {
            "knowledgeBaseLookupOutput": {
                "retrievedReferences": [
                    {"content": {"text": "Paris averages 12 rainy days in March."}},
                ]
            },
            "traceId": "trace-2",
        }}})}
        yield {"chunk": {"bytes": b"sunny."}}


def bedrock_demo():
    print("=== Bedrock Agents (recorded invoke_agent stream) ===")
    client = FakeBedrockClient()
    text = b"".join(
        event["chunk"]["bytes"]
        for event in run_bedrock_with_aagate(
            client, "AGENT123", "TSTALIASID", "session-1",
            "What is the weather in Paris?", "http://localhost:9002",
            sink=PrintSink(), heartbeat_interval_seconds=3600.0,
        )
        if "chunk" in event
    )
    print(f"\nAgent answer: {text.decode()}")
    print(f"invoke_agent called with enableTrace="
          f"{client.calls[0]['enableTrace']}")


def tool_use(name, tool_use_id, tool_input):
    return {"name": name, "toolUseId": tool_use_id, "input": tool_input}


async def strands_demo():
    print("\n=== Strands hooks (fake hook events) ===")
    state = AagateStrandsState(
        "http://localhost:9002", name="WeatherAgent", sink=PrintSink(),
        heartbeat_interval_seconds=3600.0,
    )
    agent = SimpleNamespace(name="WeatherAgent")

    # Run start: registers the agent and sends a "Run started." heartbeat.
    state.on_before_invocation(SimpleNamespace(agent=agent))

    # A successful get_weather call: invocation joined to its decision
    # by toolUseId "call_1".
    state.on_before_tool_call(SimpleNamespace(
        agent=agent, tool_use=tool_use("get_weather", "call_1", {"city": "Paris"})))
    state.on_after_tool_call(SimpleNamespace(
        agent=agent,
        tool_use=tool_use("get_weather", "call_1", {"city": "Paris"}),
        result={"content": [{"text": "sunny in Paris"}],
                "status": "success", "toolUseId": "call_1"},
        exception=None,
        duration=0.042,
    ))

    # A failing call: the exception is what marks the decision failed.
    state.on_before_tool_call(SimpleNamespace(
        agent=agent, tool_use=tool_use("get_weather", "call_2", {"city": "Nowhere"})))
    state.on_after_tool_call(SimpleNamespace(
        agent=agent,
        tool_use=tool_use("get_weather", "call_2", {"city": "Nowhere"}),
        result={"content": [{"text": "weather service down"}],
                "status": "error", "toolUseId": "call_2"},
        exception=RuntimeError("weather service down"),
        duration=0.011,
    ))

    state.on_after_invocation(SimpleNamespace(agent=agent, result=None))
    state.flush()
    print("\nEvents above were printed, not sent.")


async def main():
    bedrock_demo()
    await strands_demo()


if __name__ == "__main__":
    asyncio.run(main())
