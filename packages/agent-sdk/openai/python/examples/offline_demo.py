"""Offline demo: runs an OpenAI Agents agent against a fake Model (no API
key, no network) and prints the AAGATE telemetry the processor would
send, instead of posting it to a dashboard.

Run from this directory with the platform SDK installed::

    python3 examples/offline_demo.py
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from agents import Agent, Runner, function_tool
from agents.models.interface import Model, ModelResponse
from agents.tracing import set_trace_processors
from agents.usage import Usage

from aagate_openai import create_processor


class FakeModel(Model):
    """A Model that returns scripted Responses-API output items."""

    def __init__(self, steps):
        self._steps = list(steps)
        self._index = 0

    async def get_response(self, *args, **kwargs):
        step = self._steps[self._index]
        self._index += 1
        return ModelResponse(output=step, usage=Usage(), response_id=f"resp-{self._index}")

    def stream_response(self, *args, **kwargs):
        raise NotImplementedError


class LoggingSink:
    """A sink that logs instead of posting: the shape the real
    ``create_client_sink`` / ``create_sink`` implement."""

    def register(self, name, model="unknown", version="unknown", capabilities=None):
        print(f"[register] {name} model={model} version={version} capabilities={capabilities}")
        return {
            "agent_id": "demo-agent-1",
            "dashboard_url": "http://localhost:9002/agent/demo-agent-1",
            "did": "did:demo",
            "spiffe_id": "spiffe://demo/agent",
        }

    def send_telemetry(self, agent_id, event):
        print(f"[telemetry {agent_id}] {event['eventType']} {event['payload']}")


@function_tool
def get_weather(city: str) -> str:
    """Get the weather for a city."""
    return f"sunny in {city}"


async def main() -> None:
    processor = create_processor(
        LoggingSink(), model="gpt-4.1", version="1.0.0", heartbeat_interval_seconds=60.0
    )
    set_trace_processors([processor])
    agent = Agent(
        name="DemoAgent",
        model=FakeModel(
            [
                [
                    {
                        "type": "function_call",
                        "call_id": "c1",
                        "name": "get_weather",
                        "arguments": '{"city": "Paris"}',
                        "status": "completed",
                    }
                ],
                [
                    {
                        "type": "message",
                        "id": "m1",
                        "role": "assistant",
                        "status": "completed",
                        "content": [
                            {"type": "output_text", "text": "It is sunny in Paris.", "annotations": []}
                        ],
                    }
                ],
            ]
        ),
        tools=[get_weather],
    )
    result = await Runner.run(agent, "What is the weather in Paris?")
    print("Final output:", result.final_output)
    processor.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
