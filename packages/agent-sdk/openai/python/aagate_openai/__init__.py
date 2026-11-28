"""OpenAI Agents SDK adapter for AAGATE (Python).

One processor, wired into the platform SDK's global trace provider:
it registers the agent, reports tool calls / decisions / handoffs /
hosted-tool calls as AAGATE telemetry, and synthesizes a heartbeat
while a run is active. See :mod:`aagate_openai._processor` and
:mod:`aagate_openai._mapping`.
"""

from ._mapping import (
    HOSTED_TOOL_CALL_TYPES,
    build_tool_decision_event,
    events_for_span_end,
    events_for_span_start,
    heartbeat_event,
    hosted_tool_result,
    hosted_tool_target,
    response_output_items,
    truncate,
)
from ._processor import (
    TelemetrySink,
    create_client_sink,
    create_processor,
    create_sink,
    install_aagate_tracing,
    install_aagate_tracing_for_client,
)

__all__ = [
    "HOSTED_TOOL_CALL_TYPES",
    "TelemetrySink",
    "build_tool_decision_event",
    "create_client_sink",
    "create_processor",
    "create_sink",
    "events_for_span_end",
    "events_for_span_start",
    "heartbeat_event",
    "hosted_tool_result",
    "hosted_tool_target",
    "install_aagate_tracing",
    "install_aagate_tracing_for_client",
    "response_output_items",
    "truncate",
]
