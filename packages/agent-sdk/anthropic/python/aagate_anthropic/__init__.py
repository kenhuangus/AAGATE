"""AAGATE Anthropic adapter (Python).

Report a Claude Code session to AAGATE as telemetry via the Claude Agent
SDK's hooks. ``claude-agent-sdk`` is an optional dependency: importing
this package never loads it.
"""

from aagate_anthropic.aagate_hooks import (
    AagateHookState,
    build_tool_decision_event,
    create_aagate_hooks,
    describe_tool_target,
    run_claude_with_aagate,
)

__all__ = [
    "AagateHookState",
    "build_tool_decision_event",
    "create_aagate_hooks",
    "describe_tool_target",
    "run_claude_with_aagate",
]
