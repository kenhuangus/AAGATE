"""Unit tests for the GCP adapter callbacks. Offline, no GCP account,
no ADK install: callbacks are driven with fake inputs and a fake
telemetry sink. Run from this directory:

    python3 -m unittest discover -s tests -v
"""

import asyncio
import os
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_gcp.aagate_callbacks import (  # noqa: E402
    AagateCallbackState,
    build_tool_decision_event,
    create_aagate_callbacks,
    describe_tool_target,
)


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


def fake_tool(name="get_weather"):
    return SimpleNamespace(name=name)


def fake_tool_context(function_call_id="call_1"):
    return SimpleNamespace(function_call_id=function_call_id)


def fake_callback_context(invocation_id="inv-1", agent_name="WeatherAgent"):
    return SimpleNamespace(
        invocation_id=invocation_id,
        agent_name=agent_name,
        session=SimpleNamespace(id="session-1"),
    )


class DescribeToolTargetTests(unittest.TestCase):
    def test_prefers_known_fields(self):
        self.assertEqual(
            describe_tool_target("get_weather", {"city": "Paris"}), "Paris"
        )
        self.assertEqual(
            describe_tool_target("read_file", {"file_path": "/a/b.txt"}), "/a/b.txt"
        )
        self.assertEqual(
            describe_tool_target("fetch", {"url": "https://example.com"}),
            "https://example.com",
        )

    def test_falls_back_to_json_then_tool_name(self):
        self.assertIn("todos", describe_tool_target("todo", {"todos": [{"content": "x"}]}))
        self.assertEqual(describe_tool_target("get_weather", None), "get_weather")
        self.assertEqual(describe_tool_target("get_weather", {}), "get_weather")


class BuildToolDecisionEventTests(unittest.TestCase):
    def test_success_decision_shape(self):
        event = build_tool_decision_event(
            "agent-1",
            function_call_id="call_9",
            tool="get_weather",
            target="Paris",
            result='{"result": "sunny in Paris"}',
            success=True,
            duration_ms=12,
        )
        self.assertEqual(event["eventType"], "tool.decision")
        payload = event["payload"]
        self.assertEqual(payload["tool"], "get_weather")
        self.assertEqual(payload["action"], "get_weather")
        self.assertEqual(payload["function_call_id"], "call_9")
        self.assertEqual(payload["decision"], "allow")
        self.assertTrue(payload["success"])
        self.assertEqual(payload["durationMs"], 12)

    def test_failure_decision_carries_error(self):
        event = build_tool_decision_event(
            "agent-1",
            function_call_id="call_9",
            tool="get_weather",
            target="Paris",
            result="error: boom",
            success=False,
            error="boom",
        )
        payload = event["payload"]
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "boom")
        self.assertEqual(payload["level"], "ERROR")


class CallbackStateTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._states = []

    async def asyncTearDown(self):
        for state in self._states:
            state._stop_heartbeat()
        # Let cancelled heartbeat tasks finish so the loop closes clean.
        await asyncio.sleep(0)

    async def registered_state(self, sink=None):
        sink = sink or FakeSink()
        errors = []
        state = AagateCallbackState(
            "http://localhost:9002", sink=sink, on_error=errors.append
        )
        self._states.append(state)
        await state.on_before_agent(fake_callback_context())
        await state.flush()
        return state, sink, errors

    async def test_before_agent_registers_and_heartbeats(self):
        sink = FakeSink()
        errors = []
        state = AagateCallbackState(
            "http://localhost:9002", sink=sink, on_error=errors.append
        )
        self._states.append(state)
        await state.on_before_agent(fake_callback_context("inv-1", "WeatherAgent"))
        await state.flush()
        self.assertEqual(sink.registrations, ["WeatherAgent"])
        self.assertEqual(state.agent_id, "agent-test-1")
        self.assertEqual(len(sink.events), 1)
        self.assertEqual(sink.events[0]["eventType"], "agent.heartbeat")
        self.assertEqual(sink.events[0]["payload"]["message"], "Run started.")
        self.assertIsNotNone(state._heartbeat_task)
        self.assertFalse(state._heartbeat_task.done())

    async def test_before_agent_registers_once_per_invocation(self):
        sink = FakeSink()
        errors = []
        state = AagateCallbackState(
            "http://localhost:9002", sink=sink, on_error=errors.append
        )
        self._states.append(state)
        await state.on_before_agent(fake_callback_context("inv-1"))
        await state.on_before_agent(fake_callback_context("inv-1"))
        await state.flush()
        self.assertEqual(len(sink.registrations), 1)
        await state.on_before_agent(fake_callback_context("inv-2"))
        await state.flush()
        self.assertEqual(len(sink.registrations), 2)
        self.assertEqual(state.agent_id, "agent-test-2")

    async def test_after_agent_stops_heartbeat_and_heartbeats(self):
        state, sink, _ = await self.registered_state()
        self.assertIsNotNone(state._heartbeat_task)
        await state.on_after_agent(fake_callback_context())
        await state.flush()
        self.assertIsNone(state._heartbeat_task)
        self.assertEqual(sink.events[-1]["eventType"], "agent.heartbeat")
        self.assertEqual(sink.events[-1]["payload"]["message"], "Run finished.")
        self.assertEqual(state.pending, {})

    async def test_before_tool_emits_invocation(self):
        state, sink, _ = await self.registered_state()
        out = await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context("call_1")
        )
        self.assertIsNone(out)
        await state.flush()
        # 1 run-started heartbeat + 1 invocation
        self.assertEqual(len(sink.events), 2)
        event = sink.events[1]
        self.assertEqual(event["eventType"], "tool.invocation")
        self.assertEqual(event["payload"]["tool"], "get_weather")
        self.assertEqual(event["payload"]["target"], "Paris")
        self.assertEqual(event["payload"]["agentId"], "agent-test-1")
        self.assertIn("call_1", state.pending)
        self.assertEqual(state.pending["call_1"].tool, "get_weather")

    async def test_after_tool_emits_joined_decision(self):
        state, sink, _ = await self.registered_state()
        await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context("call_1")
        )
        out = await state.on_after_tool(
            fake_tool(),
            {"city": "Paris"},
            fake_tool_context("call_1"),
            {"result": "sunny in Paris"},
        )
        self.assertIsNone(out)
        await state.flush()
        self.assertEqual(len(sink.events), 3)
        invocation, decision = sink.events[1], sink.events[2]
        self.assertEqual(invocation["eventType"], "tool.invocation")
        self.assertEqual(decision["eventType"], "tool.decision")
        payload = decision["payload"]
        self.assertEqual(payload["function_call_id"], "call_1")
        self.assertEqual(payload["tool"], "get_weather")
        self.assertEqual(payload["target"], "Paris")
        self.assertTrue(payload["success"])
        self.assertIn("sunny in Paris", payload["result"])
        self.assertIn("durationMs", payload)
        self.assertNotIn("call_1", state.pending)

    async def test_after_tool_without_before_still_emits_decision(self):
        state, sink, _ = await self.registered_state()
        await state.on_after_tool(
            fake_tool(),
            {"city": "Paris"},
            fake_tool_context("call_1"),
            {"result": "sunny in Paris"},
        )
        await state.flush()
        self.assertEqual(len(sink.events), 2)
        self.assertEqual(sink.events[1]["eventType"], "tool.decision")
        self.assertEqual(
            sink.events[1]["payload"]["function_call_id"], "call_1"
        )

    async def test_tool_error_emits_failed_decision(self):
        state, sink, _ = await self.registered_state()
        await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context("call_1")
        )
        out = await state.on_tool_error(
            fake_tool(),
            {"city": "Paris"},
            fake_tool_context("call_1"),
            RuntimeError("weather service down"),
        )
        self.assertIsNone(out)
        await state.flush()
        self.assertEqual(len(sink.events), 3)
        decision = sink.events[2]
        self.assertEqual(decision["eventType"], "tool.decision")
        payload = decision["payload"]
        self.assertEqual(payload["function_call_id"], "call_1")
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "weather service down")
        self.assertEqual(payload["result"], "error: weather service down")
        self.assertNotIn("call_1", state.pending)

    async def test_error_dict_result_is_a_failed_decision(self):
        state, sink, _ = await self.registered_state()
        await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context("call_1")
        )
        await state.on_after_tool(
            fake_tool(),
            {"city": "Paris"},
            fake_tool_context("call_1"),
            {"error": "city not found"},
        )
        await state.flush()
        decision = sink.events[2]
        self.assertFalse(decision["payload"]["success"])
        self.assertEqual(decision["payload"]["error"], "city not found")

    async def test_missing_function_call_id_still_joins(self):
        state, sink, _ = await self.registered_state()
        await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context(None)
        )
        await state.on_after_tool(
            fake_tool(),
            {"city": "Paris"},
            fake_tool_context(None),
            {"result": "sunny in Paris"},
        )
        await state.flush()
        self.assertEqual(len(sink.events), 3)
        decision = sink.events[2]
        self.assertEqual(decision["eventType"], "tool.decision")
        self.assertEqual(decision["payload"]["tool"], "get_weather")
        self.assertTrue(decision["payload"]["success"])
        self.assertEqual(state.pending, {})

    async def test_mcp_tool_name_reported_verbatim(self):
        state, sink, _ = await self.registered_state()
        mcp_tool = "github__search_repositories"
        await state.on_before_tool(
            fake_tool(mcp_tool), {"query": "aagate"}, fake_tool_context("call_1")
        )
        await state.on_after_tool(
            fake_tool(mcp_tool),
            {"query": "aagate"},
            fake_tool_context("call_1"),
            {"result": "[]"},
        )
        await state.flush()
        self.assertEqual(len(sink.events), 3)
        for event in sink.events[1:]:
            self.assertEqual(event["payload"]["tool"], mcp_tool)

    async def test_telemetry_post_failure_never_raises_from_callback(self):
        sink = FakeSink()
        sink.send_failures = 10
        errors = []
        state = AagateCallbackState(
            "http://localhost:9002", sink=sink, on_error=errors.append
        )
        self._states.append(state)
        await state.on_before_agent(fake_callback_context())
        await state.flush()
        out = await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context("call_1")
        )
        self.assertIsNone(out)
        await state.on_tool_error(
            fake_tool(),
            {"city": "Paris"},
            fake_tool_context("call_1"),
            RuntimeError("boom"),
        )
        await state.flush()
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)

    async def test_registration_failure_drops_events(self):
        sink = FakeSink()
        sink.register_failures = 1
        errors = []
        state = AagateCallbackState(
            "http://localhost:9002", sink=sink, on_error=errors.append
        )
        self._states.append(state)
        await state.on_before_agent(fake_callback_context())
        await state.on_before_tool(
            fake_tool(), {"city": "Paris"}, fake_tool_context("call_1")
        )
        await state.flush()
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)
        self.assertIsNone(state.agent_id)


class CreateCallbacksTests(unittest.TestCase):
    def test_returns_all_five_adk_callbacks(self):
        callbacks, state = create_aagate_callbacks("http://localhost:9002")
        self.assertEqual(
            set(callbacks),
            {
                "before_agent_callback",
                "after_agent_callback",
                "before_tool_callback",
                "after_tool_callback",
                "on_tool_error_callback",
            },
        )
        # Bound methods compare equal when they wrap the same function
        # and instance; assertIs fails because each access builds a new
        # bound-method object.
        self.assertEqual(callbacks["before_tool_callback"], state.on_before_tool)
        self.assertEqual(callbacks["after_tool_callback"], state.on_after_tool)
        self.assertEqual(callbacks["on_tool_error_callback"], state.on_tool_error)
        self.assertEqual(callbacks["before_agent_callback"], state.on_before_agent)
        self.assertEqual(callbacks["after_agent_callback"], state.on_after_agent)


if __name__ == "__main__":
    unittest.main()
