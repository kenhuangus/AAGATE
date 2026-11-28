"""Pure span -> telemetry-event mapping for the OpenAI Agents SDK adapter.

No import of ``agents`` here: these functions take span-data objects (or
plain dicts with the same keys) and return the telemetry events the
AAGATE scorer understands. That keeps them testable offline with no API
key and no platform SDK installed.

What the OpenAI Agents SDK actually emits (verified against
``openai-agents`` 0.26.0, and the JS SDK 0.22.0):

- Function tools run under a ``function`` span: start = the call goes
  out, end = the result (or ``span.error``) is back.
- A handoff runs under a ``handoff`` span: ``from_agent`` is set on
  start, ``to_agent`` is set on end.
- Hosted tools (web search, file search, code interpreter) run
  server-side and get NO span of their own. They appear as output items
  inside the ``response`` span of the model call that produced them, with
  item ``type`` ``web_search_call`` / ``file_search_call`` /
  ``code_interpreter_call``. The adapter reports each such item as a tool
  event, using the item type as the tool name.
- ``agent`` spans carry the agent name and its tool list, but no model
  and no stable id, so registration is by name (+ configured
  model/version) and deduped by name in the processor.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from aagate_sdk import build_heartbeat_event, build_report_event, build_tool_call_event

#: The most text kept from a span input/output in one telemetry field.
MAX_FIELD_CHARS = 1000

#: Hosted-tool output-item types, as they appear in a response span.
HOSTED_TOOL_CALL_TYPES = frozenset(
    {
        "web_search_call",
        "file_search_call",
        "code_interpreter_call",
        # Bare names, as used by the Chat Completions converter for the same tools.
        "web_search",
        "file_search",
        "code_interpreter",
    }
)


def _get(data: Any, key: str, default: Any = None) -> Any:
    """Read ``key`` off a span-data object (attribute) or a dict (key)."""
    if data is None:
        return default
    value = getattr(data, key, None)
    if value is not None:
        return value
    if isinstance(data, dict):
        return data.get(key, default)
    return default


def truncate(value: Any, max_chars: int = MAX_FIELD_CHARS) -> str:
    if value is None:
        return ""
    text = value if isinstance(value, str) else str(value)
    if len(text) <= max_chars:
        return text
    return f"{text[:max_chars]}… (truncated)"


def build_tool_decision_event(
    agent_id: str, tool: str, target: str, result: str
) -> dict[str, Any]:
    """Pure: ``tool.decision`` telemetry event. The core SDK has no builder for it."""
    is_error = result.startswith("error:")
    return {
        "eventType": "tool.decision",
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "payload": {
            "agentId": agent_id,
            "tool": tool,
            "target": target,
            "result": result,
            "message": f"Tool {tool} completed on {target}: {result}.",
            "level": "ERROR" if is_error else "INFO",
        },
    }


def _to_display_string(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        import json

        return json.dumps(value)
    except (TypeError, ValueError):
        return str(value)


def response_output_items(data: Any) -> list[dict[str, Any]]:
    """Pull the output items out of a response span, whatever shape they came in."""
    raw = _get(data, "_response") or _get(data, "response")
    if raw is None:
        return []
    output = _get(raw, "output")
    if not isinstance(output, list):
        return []
    return [item for item in output if item is not None]


def hosted_tool_target(item: Any) -> str:
    """What a hosted-tool call acted on, for the ``target`` field."""
    action = _get(item, "action") or {}
    query = _get(action, "query")
    if isinstance(query, str) and query:
        return query
    queries = _get(item, "queries")
    if isinstance(queries, list):
        return ", ".join(str(q) for q in queries)
    code = _get(action, "code")
    if isinstance(code, str) and code:
        return truncate(code, 200)
    direct_query = _get(item, "query")
    if isinstance(direct_query, str) and direct_query:
        return direct_query
    return _to_display_string(_get(item, "id") or _get(item, "type") or "")


def hosted_tool_result(item: Any) -> str:
    """Short result text for a hosted-tool call output item."""
    status = _get(item, "status")
    if not isinstance(status, str):
        status = "completed"
    item_type = _get(item, "type")
    if item_type in ("code_interpreter_call", "code_interpreter"):
        outputs = _get(item, "outputs") or []
        logs = " ".join(
            _to_display_string(_get(output, "logs"))
            for output in outputs
            if isinstance(output, (dict, object)) and _get(output, "type") == "logs"
        )
        return truncate(f"{status}: {logs}" if logs else status)
    return status


def events_for_span_start(agent_id: str, data: Any) -> list[dict[str, Any]]:
    """Telemetry events for a span start. ``agent_id`` is the registered id."""
    if _get(data, "type") == "function" and _get(data, "name"):
        return [
            build_tool_call_event(
                agent_id,
                tool=str(_get(data, "name")),
                target=truncate(_get(data, "input")),
                result="started",
            )
        ]
    return []


def events_for_span_end(
    agent_id: str, data: Any, error: Optional[Any] = None
) -> list[dict[str, Any]]:
    """Telemetry events for a span end. ``agent_id`` is the registered id."""
    span_type = _get(data, "type")
    if span_type == "function" and _get(data, "name"):
        if error is not None:
            message = _get(error, "message") or str(error)
            result = f"error: {message}"
        else:
            result = truncate(_get(data, "output")) or "completed"
        return [
            build_tool_decision_event(
                agent_id,
                tool=str(_get(data, "name")),
                target=truncate(_get(data, "input")),
                result=result,
            )
        ]
    if span_type == "handoff":
        from_agent = _get(data, "from_agent") or "unknown agent"
        to_agent = _get(data, "to_agent") or "unknown agent"
        return [
            build_report_event(
                agent_id,
                event_type="anomaly",
                severity="Low",
                message=f"Handoff from {from_agent} to {to_agent}.",
            )
        ]
    if span_type == "response":
        events: list[dict[str, Any]] = []
        for item in response_output_items(data):
            item_type = _get(item, "type")
            if not isinstance(item_type, str) or item_type not in HOSTED_TOOL_CALL_TYPES:
                continue
            target = hosted_tool_target(item)
            events.append(
                build_tool_call_event(agent_id, tool=item_type, target=target, result="started")
            )
            events.append(
                build_tool_decision_event(
                    agent_id, tool=item_type, target=target, result=hosted_tool_result(item)
                )
            )
        return events
    return []


def heartbeat_event(agent_id: str) -> dict[str, Any]:
    """Heartbeat event for a registered agent. Re-exported for the processor."""
    return build_heartbeat_event(agent_id, "Agent heartbeat.")
