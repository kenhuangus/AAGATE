"""Tests for the OpenAI Agents SDK adapter (Python). All offline, no API key.

- The processor is tested with a recording sink and fabricated spans.
- End-to-end behaviour is tested with a real ``Runner`` + a fake
  ``Model`` (no model call ever leaves the process). The platform SDK
  is optional: these tests skip if ``openai-agents`` is not installed.
  The pure span mapping lives in ``test_mapping.py`` and runs without it.
"""

from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from typing import Any

import pytest

AGENT_ID = "test-agent-1"


class RecordingSink:
    """TelemetrySink that records instead of posting."""

    def __init__(self) -> None:
        self.registers: list[dict[str, Any]] = []
        self.events: list[dict[str, Any]] = []

    def register(self, name, model="unknown", version="unknown", capabilities=None):
        self.registers.append(
            {"name": name, "model": model, "version": version, "capabilities": capabilities}
        )
        return {
            "agent_id": AGENT_ID,
            "dashboard_url": f"http://localhost:9002/agent/{AGENT_ID}",
            "did": "did:test",
            "spiffe_id": "spiffe://test/agent",
        }

    def send_telemetry(self, agent_id, event):
        self.events.append(event)

    def of_type(self, event_type):
        return [e for e in self.events if e["eventType"] == event_type]


def fake_span(data, error=None):
    return SimpleNamespace(span_data=data, error=error)


# ---------------------------------------------------------------------------
# Processor with fabricated spans (needs the platform SDK for the class)
# ---------------------------------------------------------------------------

agents = pytest.importorskip("agents")


def make_processor(sink, **options):
    from aagate_openai import create_processor

    return create_processor(sink, **options)


def test_register_by_name_on_agent_start_and_dedupe():
    sink = RecordingSink()
    processor = make_processor(sink, model="gpt-4.1", version="1.0.0")
    processor.on_span_start(
        fake_span({"type": "agent", "name": "Researcher", "tools": ["get_weather"]})
    )
    processor.on_span_start(
        fake_span({"type": "agent", "name": "Researcher", "tools": ["get_weather"]})
    )
    assert len(sink.registers) == 1
    assert sink.registers[0] == {
        "name": "Researcher",
        "model": "gpt-4.1",
        "version": "1.0.0",
        "capabilities": ["get_weather"],
    }
    assert processor.registered_agent_id("Researcher") == AGENT_ID
    processor.shutdown()


def test_function_start_and_end_events():
    sink = RecordingSink()
    processor = make_processor(sink)
    processor.on_span_start(fake_span({"type": "agent", "name": "Worker"}))
    processor.on_span_start(
        fake_span(
            {"type": "function", "name": "get_weather", "input": '{"city": "Paris"}', "output": ""}
        )
    )
    processor.on_span_end(
        fake_span(
            {"type": "function", "name": "get_weather", "input": '{"city": "Paris"}', "output": "sunny"}
        )
    )
    processor.on_span_end(fake_span({"type": "agent", "name": "Worker"}))
    assert len(sink.of_type("tool.invocation")) == 1
    decisions = sink.of_type("tool.decision")
    assert len(decisions) == 1
    assert decisions[0]["payload"]["tool"] == "get_weather"
    assert decisions[0]["payload"]["result"] == "sunny"
    processor.shutdown()


def test_handoff_reported_on_handoff_span_end():
    sink = RecordingSink()
    processor = make_processor(sink)
    processor.on_span_start(fake_span({"type": "agent", "name": "Triage"}))
    processor.on_span_end(
        fake_span({"type": "handoff", "from_agent": "Triage", "to_agent": "Specialist"})
    )
    reports = sink.of_type("agent.anomaly.detected")
    assert len(reports) == 1
    assert reports[0]["payload"]["message"] == "Handoff from Triage to Specialist."
    processor.shutdown()


def test_heartbeat_synthesized_during_run_and_stopped_after():
    sink = RecordingSink()
    processor = make_processor(sink, heartbeat_interval_seconds=0.05)
    processor.on_span_start(fake_span({"type": "agent", "name": "Worker"}))
    time.sleep(0.18)
    during = len(sink.of_type("agent.heartbeat"))
    assert during >= 1
    processor.on_span_end(fake_span({"type": "agent", "name": "Worker"}))
    time.sleep(0.18)
    assert len(sink.of_type("agent.heartbeat")) == during
    processor.shutdown()


def test_processor_never_raises_when_sink_fails():
    class FailingSink:
        def register(self, *args, **kwargs):
            raise RuntimeError("dashboard down")

        def send_telemetry(self, *args, **kwargs):
            raise RuntimeError("dashboard down")

    errors: list[BaseException] = []
    processor = make_processor(FailingSink(), on_error=errors.append)
    processor.on_span_start(fake_span({"type": "agent", "name": "Worker"}))
    processor.on_span_end(
        fake_span({"type": "function", "name": "get_weather", "input": "{}", "output": ""})
    )
    assert errors, "failures should be reported via on_error, not raised"
    processor.shutdown()


# ---------------------------------------------------------------------------
# End to end with Runner + a fake Model (offline, no API key)
# ---------------------------------------------------------------------------

from agents import Agent, Runner, function_tool, handoff  # noqa: E402
from agents.models.interface import Model, ModelResponse  # noqa: E402
from agents.tracing import set_trace_processors  # noqa: E402
from agents.usage import Usage  # noqa: E402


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


@pytest.fixture(autouse=True)
def _isolate_processors():
    yield
    set_trace_processors([])


def test_function_tool_reported_around_real_run():
    sink = RecordingSink()
    processor = make_processor(sink, model="gpt-4.1", version="1.0.0")
    set_trace_processors([processor])

    @function_tool
    def get_weather(city: str) -> str:
        """Get the weather for a city."""
        return f"sunny in {city}"

    agent = Agent(
        name="RunnerAgent",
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
                            {"type": "output_text", "text": "done", "annotations": []}
                        ],
                    }
                ],
            ]
        ),
        tools=[get_weather],
    )
    result = asyncio.run(Runner.run(agent, "hi"))
    assert result.final_output == "done"
    assert len(sink.registers) == 1
    assert sink.registers[0]["name"] == "RunnerAgent"
    assert sink.registers[0]["model"] == "gpt-4.1"
    assert len(sink.of_type("tool.invocation")) == 1
    decisions = sink.of_type("tool.decision")
    assert len(decisions) == 1
    assert decisions[0]["payload"]["tool"] == "get_weather"
    assert decisions[0]["payload"]["result"] == "sunny in Paris"
    processor.shutdown()


def test_handoff_reported_around_real_run():
    sink = RecordingSink()
    processor = make_processor(sink)
    set_trace_processors([processor])

    specialist = Agent(
        name="Specialist",
        model=FakeModel(
            [
                [
                    {
                        "type": "message",
                        "id": "m1",
                        "role": "assistant",
                        "status": "completed",
                        "content": [
                            {"type": "output_text", "text": "specialist done", "annotations": []}
                        ],
                    }
                ]
            ]
        ),
    )
    triage = Agent(
        name="Triage",
        model=FakeModel(
            [
                [
                    {
                        "type": "function_call",
                        "call_id": "h1",
                        "name": "transfer_to_specialist",
                        "arguments": "{}",
                        "status": "completed",
                    }
                ]
            ]
        ),
        handoffs=[handoff(specialist)],
    )
    result = asyncio.run(Runner.run(triage, "hi"))
    assert result.final_output == "specialist done"
    assert sorted(r["name"] for r in sink.registers) == ["Specialist", "Triage"]
    reports = sink.of_type("agent.anomaly.detected")
    assert len(reports) == 1
    assert reports[0]["payload"]["message"] == "Handoff from Triage to Specialist."
    processor.shutdown()


def test_hosted_tool_call_reported_from_real_response_span():
    from agents.tracing import response_span, trace

    sink = RecordingSink()
    processor = make_processor(sink)
    set_trace_processors([processor])

    # A fake Model never emits response spans (model tracing is done by
    # the model implementation), so emit a real response span the way a
    # Responses-API model call would produce one.
    with trace("hosted-tool-test"):
        with response_span(
            response=SimpleNamespace(
                output=[
                    {
                        "type": "web_search_call",
                        "id": "ws1",
                        "status": "completed",
                        "action": {"type": "search", "query": "cats"},
                    }
                ]
            )
        ):
            pass
    assert len(sink.of_type("tool.invocation")) == 1
    assert len(sink.of_type("tool.decision")) == 1
    assert sink.of_type("tool.invocation")[0]["payload"] == {
        "agentId": AGENT_ID,
        "tool": "web_search_call",
        "target": "cats",
        "result": "started",
        "message": "Tool web_search_call called on cats: started.",
        "level": "INFO",
    }
    processor.shutdown()


def test_tool_error_reported_as_decision_around_real_run():
    sink = RecordingSink()
    processor = make_processor(sink)
    set_trace_processors([processor])

    @function_tool
    def failing_tool(q: str) -> str:
        """A tool that always fails."""
        raise ValueError("boom")

    agent = Agent(
        name="ErrorAgent",
        model=FakeModel(
            [
                [
                    {
                        "type": "function_call",
                        "call_id": "c1",
                        "name": "failing_tool",
                        "arguments": '{"q": "x"}',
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
                            {"type": "output_text", "text": "it failed", "annotations": []}
                        ],
                    }
                ],
            ]
        ),
        tools=[failing_tool],
    )
    result = asyncio.run(Runner.run(agent, "hi"))
    assert result.final_output == "it failed"
    decisions = sink.of_type("tool.decision")
    assert len(decisions) == 1
    assert decisions[0]["payload"]["tool"] == "failing_tool"
    # The SDK redacts tool error text by default (trace_include_sensitive_data
    # is off), so the decision carries the generic span error, not "boom".
    assert decisions[0]["payload"]["result"] == "error: Error running tool (non-fatal)"
    assert decisions[0]["payload"]["level"] == "ERROR"
    processor.shutdown()


def test_heartbeats_during_slow_run_and_stopped_after():
    sink = RecordingSink()
    processor = make_processor(sink, heartbeat_interval_seconds=0.05)
    set_trace_processors([processor])

    @function_tool
    async def slow_lookup(q: str) -> str:
        """A slow tool."""
        await asyncio.sleep(0.3)
        return "ok"

    agent = Agent(
        name="SlowAgent",
        model=FakeModel(
            [
                [
                    {
                        "type": "function_call",
                        "call_id": "c1",
                        "name": "slow_lookup",
                        "arguments": '{"q": "x"}',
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
                            {"type": "output_text", "text": "done", "annotations": []}
                        ],
                    }
                ],
            ]
        ),
        tools=[slow_lookup],
    )
    result = asyncio.run(Runner.run(agent, "hi"))
    assert result.final_output == "done"
    during = len(sink.of_type("agent.heartbeat"))
    assert during >= 1
    processor.shutdown()
    time.sleep(0.2)
    assert len(sink.of_type("agent.heartbeat")) == during
