"""AAGATE GCP adapter (Python).

Report a Google ADK agent run to AAGATE as telemetry via ADK
before_tool/after_tool callbacks. ``google-adk`` is an optional
dependency: importing this package never loads it.
"""

from aagate_gcp.aagate_callbacks import (
    ADK_VERSION,
    AagateCallbackState,
    build_tool_decision_event,
    create_aagate_callbacks,
    describe_tool_target,
    run_adk_with_aagate,
)

__all__ = [
    "ADK_VERSION",
    "AagateCallbackState",
    "build_tool_decision_event",
    "create_aagate_callbacks",
    "describe_tool_target",
    "run_adk_with_aagate",
]
