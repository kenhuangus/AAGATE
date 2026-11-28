"""Unit tests for the Semantic Kernel filter and Agent Framework
middleware. Offline, no Azure account, no SK / Agent Framework
install: the filter is driven with fake contexts and a fake telemetry
sink. Run from this directory:

    python3 -m unittest discover -s tests -v
"""

import asyncio
import os
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_microsoft.sk_filter import (  # noqa: E402
    AagateFilterState,
    _arguments_as_dict,
    _tool_name,
    create_aagate_sk_filter,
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


def fake_sk_context(plugin_name="tools", name="get_weather", arguments=None, result="sunny in Paris"):
    function = SimpleNamespace(plugin_name=plugin_name, name=name)
    return SimpleNamespace(
        function=function,
        arguments=dict(arguments or {"city": "Paris"}),
        result=SimpleNamespace(value=result),
        is_streaming=False,
    )


def fake_af_context(name="get_weather", arguments=None, result="sunny in Paris"):
    function = SimpleNamespace(name=name)
    return SimpleNamespace(
        function=function,
        arguments=dict(arguments or {"city": "Paris"}),
        result=result,
    )


class ToolNameTests(unittest.TestCase):
    def test_plugin_prefix(self):
        self.assertEqual(_tool_name("tools", "get_weather"), "tools.get_weather")
        self.assertEqual(_tool_name(None, "get_weather"), "get_weather")
        self.assertEqual(_tool_name("", "get_weather"), "get_weather")

    def test_arguments_as_dict(self):
        self.assertEqual(_arguments_as_dict({"city": "Paris"}), {"city": "Paris"})
        self.assertEqual(_arguments_as_dict(None), {})

        class Model:
            def model_dump(self):
                return {"city": "Rome"}

        self.assertEqual(_arguments_as_dict(Model()), {"city": "Rome"})


class SkFilterTests(unittest.IsolatedAsyncioTestCase):
    def _state(self, **kwargs):
        sink = FakeSink()
        errors = []
        state = AagateFilterState(
            "http://localhost:9002",
            name="WeatherAgent",
            sink=sink,
            on_error=errors.append,
            heartbeat_interval_seconds=3600,
            **kwargs,
        )
        return state, sink, errors

    async def test_successful_call_reports_invocation_and_decision(self):
        sink = FakeSink()
        errors = []
        filter_fn, state = create_aagate_sk_filter(
            "http://localhost:9002", name="WeatherAgent", sink=sink,
            on_error=errors.append, heartbeat_interval_seconds=3600,
        )
        context = fake_sk_context()

        async def next_fn(ctx):
            ctx.result = SimpleNamespace(value="sunny in Paris")

        await filter_fn(context, next_fn)
        state.finish_run()
        self.assertTrue(state.flush())

        self.assertEqual(errors, [])
        self.assertEqual(sink.registrations, ["WeatherAgent"])
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("agent.heartbeat", kinds)
        self.assertIn("tool.invocation", kinds)
        self.assertIn("tool.decision", kinds)
        invocation = next(e for e in sink.events if e["eventType"] == "tool.invocation")
        decision = next(e for e in sink.events if e["eventType"] == "tool.decision")
        self.assertEqual(invocation["payload"]["tool"], "tools.get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")
        self.assertEqual(decision["payload"]["tool"], "tools.get_weather")
        self.assertEqual(
            decision["payload"]["function_call_id"],
            invocation["payload"]["function_call_id"],
        )
        self.assertTrue(decision["payload"]["success"])
        self.assertIn("sunny in Paris", decision["payload"]["result"])
        self.assertEqual(decision["payload"]["decision"], "allow")

    async def test_failing_tool_reports_failed_decision_and_reraises(self):
        sink = FakeSink()
        errors = []
        filter_fn, state = create_aagate_sk_filter(
            "http://localhost:9002", name="WeatherAgent", sink=sink,
            on_error=errors.append, heartbeat_interval_seconds=3600,
        )
        context = fake_sk_context(arguments={"city": "Nowhere"})

        async def next_fn(ctx):
            raise RuntimeError("weather service down")

        with self.assertRaises(RuntimeError):
            await filter_fn(context, next_fn)
        state.finish_run()
        self.assertTrue(state.flush())

        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        payload = decisions[0]["payload"]
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "weather service down")

    async def test_telemetry_failure_never_breaks_the_call(self):
        sink = FakeSink()
        errors = []
        sink.send_failures = 100
        filter_fn, state = create_aagate_sk_filter(
            "http://localhost:9002", name="WeatherAgent", sink=sink,
            on_error=errors.append, heartbeat_interval_seconds=3600,
        )
        context = fake_sk_context()
        called = []

        async def next_fn(ctx):
            called.append(True)
            ctx.result = SimpleNamespace(value="sunny in Paris")

        await filter_fn(context, next_fn)
        state.finish_run()
        self.assertTrue(state.flush())
        self.assertEqual(called, [True])
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)

    async def test_registration_failure_drops_events_without_raising(self):
        sink = FakeSink()
        errors = []
        sink.register_failures = 100
        filter_fn, state = create_aagate_sk_filter(
            "http://localhost:9002", name="WeatherAgent", sink=sink,
            on_error=errors.append, heartbeat_interval_seconds=3600,
        )
        context = fake_sk_context()

        async def next_fn(ctx):
            ctx.result = SimpleNamespace(value="sunny in Paris")

        await filter_fn(context, next_fn)
        state.finish_run()
        self.assertTrue(state.flush())
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)

    async def test_agent_framework_middleware_reports_the_same_events(self):
        state, sink, errors = self._state()
        # The middleware path shares AagateFilterState; drive the
        # underlying method directly (the @function_middleware wrapper
        # needs agent-framework installed and is covered by the
        # real-wiring test).
        context = fake_af_context()

        async def next_fn():
            context.result = "sunny in Paris"

        await state.agent_framework_middleware(context, next_fn)
        state.finish_run()
        self.assertTrue(state.flush())
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("tool.invocation", kinds)
        self.assertIn("tool.decision", kinds)
        invocation = next(e for e in sink.events if e["eventType"] == "tool.invocation")
        self.assertEqual(invocation["payload"]["tool"], "get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")

    async def test_agent_framework_middleware_failure_reraises(self):
        state, sink, errors = self._state()
        context = fake_af_context()

        async def next_fn():
            raise ValueError("bad location")

        with self.assertRaises(ValueError):
            await state.agent_framework_middleware(context, next_fn)
        state.finish_run()
        self.assertTrue(state.flush())
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertFalse(decisions[0]["payload"]["success"])


if __name__ == "__main__":
    unittest.main()
