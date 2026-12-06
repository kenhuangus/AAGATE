"""Unit tests for the Anthropic adapter hooks. Offline, no API key, no
Claude Code CLI: hook callbacks are driven with fake inputs and a fake
telemetry sink. Run from this directory:

    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_anthropic.aagate_hooks import (  # noqa: E402
    AagateHookState,
    build_tool_decision_event,
    describe_tool_target,
)

try:
    import claude_agent_sdk  # noqa: F401
except ImportError:
    claude_agent_sdk = None


class FakeSink:
    """Synchronous sink (like AagateClient) recording calls."""

    def __init__(self):
        self.events = []
        self.registrations = []
        self.send_failures = 0
        self.register_failures = 0
        self.agent_counter = 0

    def register(self, name, model="unknown", version="unknown", capabilities=None):
        if self.register_failures > 0:
            self.register_failures -= 1
            raise RuntimeError("registration refused")
        self.registrations.append(name)
        self.agent_counter += 1
        return {
            "agent_id": f"agent-test-{self.agent_counter}",
            "dashboard_url": f"http://localhost:9002/agent/agent-test-{self.agent_counter}",
            "did": f"did:aagate:agent-test-{self.agent_counter}",
            "spiffe_id": f"spiffe://aagate/agent-test-{self.agent_counter}",
        }

    def send_telemetry_event(self, event):
        if self.send_failures > 0:
            self.send_failures -= 1
            raise RuntimeError("telemetry POST failed with 500.")
        self.events.append(event)


BASE = {
    "session_id": "session-1",
    "transcript_path": "/tmp/transcript.jsonl",
    "cwd": "/tmp/work",
}


def pre_tool_use(tool="Read", tool_input=None):
    return {
        **BASE,
        "hook_event_name": "PreToolUse",
        "tool_name": tool,
        "tool_input": tool_input if tool_input is not None else {"file_path": "/tmp/work/a.txt"},
        "tool_use_id": "toolu_1",
    }


def post_tool_use(tool_use_id="toolu_1"):
    return {
        **BASE,
        "hook_event_name": "PostToolUse",
        "tool_name": "Read",
        "tool_input": {"file_path": "/tmp/work/a.txt"},
        "tool_response": "file contents",
        "tool_use_id": tool_use_id,
        "duration_ms": 42,
    }


def post_tool_use_failure(tool_use_id="toolu_1", error="Bash exited with code 1"):
    return {
        **BASE,
        "hook_event_name": "PostToolUseFailure",
        "tool_name": "Bash",
        "tool_input": {"command": "false"},
        "tool_use_id": tool_use_id,
        "error": error,
        "duration_ms": 7,
    }


def session_start(session_id="session-1"):
    return {
        **BASE,
        "session_id": session_id,
        "hook_event_name": "SessionStart",
        "source": "startup",
        "model": "claude-opus-4-6",
    }


def session_end(reason="logout"):
    return {**BASE, "hook_event_name": "SessionEnd", "reason": reason}


class DescribeToolTargetTests(unittest.TestCase):
    def test_prefers_known_fields(self):
        self.assertEqual(describe_tool_target("Read", {"file_path": "/a/b.txt"}), "/a/b.txt")
        self.assertEqual(describe_tool_target("Bash", {"command": "ls -la"}), "ls -la")
        self.assertEqual(
            describe_tool_target("WebFetch", {"url": "https://example.com"}),
            "https://example.com",
        )

    def test_falls_back_to_json_then_tool_name(self):
        self.assertIn("todos", describe_tool_target("TodoWrite", {"todos": [{"content": "x"}]}))
        self.assertEqual(describe_tool_target("Bash", None), "Bash")
        self.assertEqual(describe_tool_target("Bash", {}), "Bash")


class BuildToolDecisionEventTests(unittest.TestCase):
    def test_success_decision_shape(self):
        event = build_tool_decision_event(
            "agent-1",
            tool_use_id="toolu_9",
            tool="Read",
            target="/a.txt",
            result="ok",
            success=True,
            duration_ms=12,
        )
        self.assertEqual(event["eventType"], "tool.decision")
        payload = event["payload"]
        self.assertEqual(payload["tool"], "Read")
        self.assertEqual(payload["action"], "Read")
        self.assertEqual(payload["tool_use_id"], "toolu_9")
        self.assertEqual(payload["decision"], "allow")
        self.assertTrue(payload["success"])
        self.assertEqual(payload["durationMs"], 12)

    def test_failure_decision_carries_error(self):
        event = build_tool_decision_event(
            "agent-1",
            tool_use_id="toolu_9",
            tool="Bash",
            target="false",
            result="error: boom",
            success=False,
            error="boom",
        )
        payload = event["payload"]
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "boom")
        self.assertEqual(payload["level"], "ERROR")


class HookStateTests(unittest.IsolatedAsyncioTestCase):
    async def registered_state(self, sink=None):
        sink = sink or FakeSink()
        errors = []
        state = AagateHookState(
            "http://localhost:9002", sink=sink, on_error=errors.append
        )
        await state.on_session_start(session_start(), None, {})
        await state.flush()
        return state, sink, errors

    async def test_pre_tool_use_emits_invocation(self):
        state, sink, _ = await self.registered_state()
        out = await state.on_pre_tool_use(pre_tool_use(), "toolu_1", {})
        self.assertEqual(out, {})
        await state.flush()
        self.assertEqual(len(sink.events), 1)
        event = sink.events[0]
        self.assertEqual(event["eventType"], "tool.invocation")
        self.assertEqual(event["payload"]["tool"], "Read")
        self.assertEqual(event["payload"]["target"], "/tmp/work/a.txt")
        self.assertEqual(event["payload"]["agentId"], "agent-test-1")
        self.assertEqual(state.pending["toolu_1"].tool, "Read")

    async def test_post_tool_use_emits_joined_decision(self):
        state, sink, _ = await self.registered_state()
        await state.on_pre_tool_use(pre_tool_use(), "toolu_1", {})
        await state.on_post_tool_use(post_tool_use(), "toolu_1", {})
        await state.flush()
        self.assertEqual(len(sink.events), 2)
        invocation, decision = sink.events
        self.assertEqual(invocation["eventType"], "tool.invocation")
        self.assertEqual(decision["eventType"], "tool.decision")
        payload = decision["payload"]
        self.assertEqual(payload["tool_use_id"], "toolu_1")
        self.assertEqual(payload["tool"], "Read")
        self.assertEqual(payload["target"], "/tmp/work/a.txt")
        self.assertTrue(payload["success"])
        self.assertEqual(payload["result"], "ok")
        self.assertEqual(payload["durationMs"], 42)
        self.assertNotIn("toolu_1", state.pending)

    async def test_post_tool_use_failure_emits_decision_with_error(self):
        state, sink, _ = await self.registered_state()
        await state.on_pre_tool_use(pre_tool_use("Bash", {"command": "false"}), "toolu_1", {})
        out = await state.on_post_tool_use_failure(post_tool_use_failure(), "toolu_1", {})
        self.assertEqual(out, {})
        await state.flush()
        self.assertEqual(len(sink.events), 2)
        decision = sink.events[1]
        self.assertEqual(decision["eventType"], "tool.decision")
        payload = decision["payload"]
        self.assertEqual(payload["tool_use_id"], "toolu_1")
        self.assertEqual(payload["tool"], "Bash")
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "Bash exited with code 1")
        self.assertEqual(payload["result"], "error: Bash exited with code 1")
        self.assertNotIn("toolu_1", state.pending)

    async def test_post_tool_use_without_pre_still_emits_decision(self):
        state, sink, _ = await self.registered_state()
        await state.on_post_tool_use(post_tool_use(), "toolu_1", {})
        await state.flush()
        self.assertEqual(len(sink.events), 1)
        self.assertEqual(sink.events[0]["eventType"], "tool.decision")

    async def test_mcp_tool_name_reported_verbatim(self):
        state, sink, _ = await self.registered_state()
        mcp_tool = "mcp__github__search_repositories"
        await state.on_pre_tool_use(pre_tool_use(mcp_tool, {"query": "aagate"}), "toolu_1", {})
        post = post_tool_use()
        post["tool_name"] = mcp_tool
        post["tool_input"] = {"query": "aagate"}
        await state.on_post_tool_use(post, "toolu_1", {})
        await state.flush()
        self.assertEqual(len(sink.events), 2)
        for event in sink.events:
            self.assertEqual(event["payload"]["tool"], mcp_tool)

    async def test_session_start_registers_once_per_session_id(self):
        sink = FakeSink()
        errors = []
        state = AagateHookState("http://localhost:9002", sink=sink, on_error=errors.append)
        await state.on_session_start(session_start("session-1"), None, {})
        await state.on_session_start(session_start("session-1"), None, {})
        await state.flush()
        self.assertEqual(len(sink.registrations), 1)
        await state.on_session_start(session_start("session-2"), None, {})
        await state.flush()
        self.assertEqual(len(sink.registrations), 2)
        self.assertEqual(state.agent_id, "agent-test-2")

    async def test_session_end_and_stop_emit_heartbeats(self):
        state, sink, _ = await self.registered_state()
        await state.on_stop({}, None, {})
        out = await state.on_session_end(session_end("logout"), None, {})
        self.assertEqual(out, {})
        await state.flush()
        self.assertEqual(len(sink.events), 2)
        for event in sink.events:
            self.assertEqual(event["eventType"], "agent.heartbeat")
        self.assertEqual(
            [e["payload"]["message"] for e in sink.events],
            ["Turn complete.", "Session ended: logout."],
        )

    async def test_telemetry_post_failure_never_raises_from_hook(self):
        sink = FakeSink()
        sink.send_failures = 10
        errors = []
        state = AagateHookState("http://localhost:9002", sink=sink, on_error=errors.append)
        await state.on_session_start(session_start(), None, {})
        await state.flush()
        out = await state.on_pre_tool_use(pre_tool_use(), "toolu_1", {})
        self.assertEqual(out, {})
        await state.on_post_tool_use_failure(post_tool_use_failure(), "toolu_1", {})
        await state.flush()
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)

    async def test_registration_failure_drops_events(self):
        sink = FakeSink()
        sink.register_failures = 1
        errors = []
        state = AagateHookState("http://localhost:9002", sink=sink, on_error=errors.append)
        await state.on_session_start(session_start(), None, {})
        await state.on_pre_tool_use(pre_tool_use(), "toolu_1", {})
        await state.flush()
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)
        self.assertIsNone(state.agent_id)


@unittest.skipUnless(claude_agent_sdk is not None, "claude-agent-sdk not installed")
class CreateHooksWiringTests(unittest.TestCase):
    def test_one_matcher_star_per_event(self):
        from aagate_anthropic.aagate_hooks import create_aagate_hooks

        hooks, state = create_aagate_hooks("http://localhost:9002")
        for event in (
            "PreToolUse",
            "PostToolUse",
            "PostToolUseFailure",
            "SessionStart",
            "SessionEnd",
            "Stop",
        ):
            self.assertIn(event, hooks)
            self.assertEqual(len(hooks[event]), 1)
            self.assertEqual(hooks[event][0].matcher, "*")
            self.assertEqual(len(hooks[event][0].hooks), 1)
        self.assertIsInstance(state, AagateHookState)


if __name__ == "__main__":
    unittest.main()
