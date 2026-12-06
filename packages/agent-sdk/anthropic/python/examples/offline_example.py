"""Offline example: drive the AAGATE Anthropic hooks with fake hook inputs.
No Claude Code CLI, no API key, no AAGATE server — the sink just prints
the telemetry events the hooks would have POSTed.

Run from packages/agent-sdk/anthropic/python:

    python3 examples/offline_example.py
"""

import asyncio
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_anthropic.aagate_hooks import AagateHookState  # noqa: E402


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


async def main():
    state = AagateHookState(
        "http://localhost:9002", name="Offline Demo Agent", sink=PrintSink()
    )
    base = {
        "session_id": "session-offline",
        "transcript_path": "/tmp/transcript.jsonl",
        "cwd": "/tmp/work",
    }

    await state.on_session_start(
        {**base, "hook_event_name": "SessionStart", "source": "startup"}, None, {}
    )
    await state.flush()

    await state.on_pre_tool_use(
        {
            **base,
            "hook_event_name": "PreToolUse",
            "tool_name": "Read",
            "tool_input": {"file_path": "/tmp/work/notes.md"},
            "tool_use_id": "toolu_offline_1",
        },
        "toolu_offline_1",
        {},
    )
    await state.on_post_tool_use(
        {
            **base,
            "hook_event_name": "PostToolUse",
            "tool_name": "Read",
            "tool_input": {"file_path": "/tmp/work/notes.md"},
            "tool_response": "notes",
            "tool_use_id": "toolu_offline_1",
            "duration_ms": 3,
        },
        "toolu_offline_1",
        {},
    )

    # A failed Bash call: PostToolUse never fires for failures, so the
    # PostToolUseFailure hook is what records the decision.
    await state.on_pre_tool_use(
        {
            **base,
            "hook_event_name": "PreToolUse",
            "tool_name": "Bash",
            "tool_input": {"command": "exit 1"},
            "tool_use_id": "toolu_offline_2",
        },
        "toolu_offline_2",
        {},
    )
    await state.on_post_tool_use_failure(
        {
            **base,
            "hook_event_name": "PostToolUseFailure",
            "tool_name": "Bash",
            "tool_input": {"command": "exit 1"},
            "tool_use_id": "toolu_offline_2",
            "error": "Bash exited with code 1",
            "duration_ms": 5,
        },
        "toolu_offline_2",
        {},
    )

    # An MCP tool is reported verbatim as its tool name.
    await state.on_pre_tool_use(
        {
            **base,
            "hook_event_name": "PreToolUse",
            "tool_name": "mcp__github__search_repositories",
            "tool_input": {"query": "aagate"},
            "tool_use_id": "toolu_offline_3",
        },
        "toolu_offline_3",
        {},
    )
    await state.on_post_tool_use(
        {
            **base,
            "hook_event_name": "PostToolUse",
            "tool_name": "mcp__github__search_repositories",
            "tool_input": {"query": "aagate"},
            "tool_response": "[]",
            "tool_use_id": "toolu_offline_3",
            "duration_ms": 11,
        },
        "toolu_offline_3",
        {},
    )

    await state.on_session_end(
        {**base, "hook_event_name": "SessionEnd", "reason": "logout"}, None, {}
    )
    await state.flush()
    print("\nEvents above were printed, not sent.")


if __name__ == "__main__":
    asyncio.run(main())
