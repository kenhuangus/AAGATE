"""Pure span -> telemetry-event mapping tests. No platform SDK import.

These run with no ``openai-agents`` installed and no API key: the mapping
takes plain dicts / SimpleNamespace span data.
"""

from __future__ import annotations

from types import SimpleNamespace

from aagate_openai._mapping import (
    build_tool_decision_event,
    events_for_span_end,
    events_for_span_start,
)

AGENT_ID = "test-agent-1"


# ---------------------------------------------------------------------------
# Pure span mapping (no platform SDK import)
# ---------------------------------------------------------------------------


def test_function_span_start_is_tool_invocation_and_end_is_tool_decision():
    start = events_for_span_start(
        AGENT_ID,
        {"type": "function", "name": "get_weather", "input": '{"city": "Paris"}', "output": ""},
    )
    assert len(start) == 1
    assert start[0]["eventType"] == "tool.invocation"
    assert start[0]["payload"] == {
        "agentId": AGENT_ID,
        "tool": "get_weather",
        "target": '{"city": "Paris"}',
        "result": "started",
        "message": 'Tool get_weather called on {"city": "Paris"}: started.',
        "level": "INFO",
    }

    end = events_for_span_end(
        AGENT_ID,
        {"type": "function", "name": "get_weather", "input": '{"city": "Paris"}', "output": "sunny"},
        None,
    )
    assert len(end) == 1
    assert end[0]["eventType"] == "tool.decision"
    assert end[0]["payload"]["tool"] == "get_weather"
    assert end[0]["payload"]["result"] == "sunny"
    assert end[0]["payload"]["level"] == "INFO"


def test_tool_end_with_error_is_tool_decision_with_error_result():
    end = events_for_span_end(
        AGENT_ID,
        {"type": "function", "name": "get_weather", "input": '{"city": "Paris"}', "output": ""},
        SimpleNamespace(message="Error running tool"),
    )
    assert len(end) == 1
    assert end[0]["eventType"] == "tool.decision"
    assert end[0]["payload"]["result"] == "error: Error running tool"
    assert end[0]["payload"]["level"] == "ERROR"


def test_handoff_span_end_is_low_severity_report_naming_both_agents():
    end = events_for_span_end(
        AGENT_ID, {"type": "handoff", "from_agent": "Triage", "to_agent": "Specialist"}, None
    )
    assert len(end) == 1
    assert end[0]["eventType"] == "agent.anomaly.detected"
    assert end[0]["payload"]["severity"] == "Low"
    assert end[0]["payload"]["level"] == "INFO"
    assert end[0]["payload"]["message"] == "Handoff from Triage to Specialist."


def test_hosted_tool_items_in_response_span_are_tool_events_by_item_type():
    end = events_for_span_end(
        AGENT_ID,
        {
            "type": "response",
            "response": {
                "output": [
                    {
                        "type": "web_search_call",
                        "id": "ws1",
                        "status": "completed",
                        "action": {"type": "search", "query": "cats"},
                    },
                    {
                        "type": "file_search_call",
                        "id": "fs1",
                        "status": "completed",
                        "queries": ["agent security"],
                    },
                    {"type": "message", "content": "not a tool call"},
                ]
            },
        },
        None,
    )
    assert [e["eventType"] for e in end] == [
        "tool.invocation",
        "tool.decision",
        "tool.invocation",
        "tool.decision",
    ]
    assert end[0]["payload"]["tool"] == "web_search_call"
    assert end[0]["payload"]["target"] == "cats"
    assert end[1]["payload"]["tool"] == "web_search_call"
    assert end[1]["payload"]["result"] == "completed"
    assert end[2]["payload"]["tool"] == "file_search_call"
    assert end[2]["payload"]["target"] == "agent security"


def test_other_span_types_produce_no_events():
    for span_type in ("generation", "turn", "task", "agent", "custom"):
        assert events_for_span_start(AGENT_ID, {"type": span_type}) == []
        assert events_for_span_end(AGENT_ID, {"type": span_type}, None) == []


def test_tool_decision_event_marks_error_results():
    event = build_tool_decision_event(AGENT_ID, "get_weather", "{}", "error: boom")
    assert event["eventType"] == "tool.decision"
    assert event["payload"]["level"] == "ERROR"


