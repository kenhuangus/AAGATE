"""Unit tests for the Strands hooks. Offline, no AWS account, no
model key: hook callbacks are driven with fake events and a fake
telemetry sink. Run from this directory:

    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_aws.strands_hooks import (  # noqa: E402
    AagateStrandsState,
    create_aagate_hooks,
    describe_tool_result,
)
from test_bedrock_wrapper import FakeSink  # noqa: E402


def agent(name="WeatherAgent"):
    return SimpleNamespace(name=name)


def before_inv(name="WeatherAgent"):
    return SimpleNamespace(agent=agent(name))


def after_inv(name="WeatherAgent"):
    return SimpleNamespace(agent=agent(name), result=None)


def before_tool(name="get_weather", tool_use_id="call_1", tool_input=None):
    return SimpleNamespace(
        agent=agent(),
        tool_use={
            "name": name,
            "toolUseId": tool_use_id,
            "input": tool_input if tool_input is not None else {"city": "Paris"},
        },
    )


def after_tool(name="get_weather", tool_use_id="call_1", result=None,
               exception=None, duration=0.042):
    return SimpleNamespace(
        agent=agent(),
        tool_use={"name": name, "toolUseId": tool_use_id, "input": {"city": "Paris"}},
        result=result if result is not None else {
            "content": [{"text": "sunny in Paris"}],
            "status": "success",
            "toolUseId": tool_use_id,
        },
        exception=exception,
        duration=duration,
    )


def make_state(sink=None, **options):
    sink = sink if sink is not None else FakeSink()
    errors = []
    options.setdefault("heartbeat_interval_seconds", 3600.0)
    state = AagateStrandsState(
        "http://localhost:9002",
        name="WeatherAgent",
        sink=sink,
        on_error=errors.append,
        **options,
    )
    return state, sink, errors


class DescribeResultTests(unittest.TestCase):
    def test_success_joins_text_blocks(self):
        result, success, error = describe_tool_result(
            {"content": [{"text": "sunny"}, {"text": "in Paris"}], "status": "success"},
            None,
        )
        self.assertEqual(result, "sunny\nin Paris")
        self.assertTrue(success)
        self.assertIsNone(error)

    def test_error_status_is_a_failed_decision(self):
        result, success, error = describe_tool_result(
            {"content": [{"text": "weather service down"}], "status": "error"},
            None,
        )
        self.assertFalse(success)
        self.assertEqual(error, "weather service down")

    def test_exception_is_a_failed_decision(self):
        result, success, error = describe_tool_result(
            {"content": [{"text": "partial"}], "status": "success"},
            RuntimeError("weather service down"),
        )
        self.assertFalse(success)
        self.assertEqual(error, "weather service down")
        self.assertIn("weather service down", result)

    def test_json_block_is_summarized(self):
        result, success, error = describe_tool_result(
            {"content": [{"json": {"temp": 21}}], "status": "success"},
            None,
        )
        self.assertIn("21", result)
        self.assertTrue(success)


class HookTests(unittest.TestCase):
    def test_full_run_reports_tool_call(self):
        state, sink, errors = make_state()
        state.on_before_invocation(before_inv())
        state.on_before_tool_call(before_tool())
        state.on_after_tool_call(after_tool())
        state.on_after_invocation(after_inv())
        state.flush()

        self.assertEqual(errors, [])
        self.assertEqual(sink.registrations, [("WeatherAgent", "unknown", "strands-agents-1.68.0")])
        kinds = [e["eventType"] for e in sink.events]
        self.assertEqual(kinds.count("agent.heartbeat"), 2)  # started + finished
        self.assertEqual(kinds.count("tool.invocation"), 1)
        self.assertEqual(kinds.count("tool.decision"), 1)

        invocation = next(
            e for e in sink.events if e["eventType"] == "tool.invocation"
        )
        decision = next(
            e for e in sink.events if e["eventType"] == "tool.decision"
        )
        self.assertEqual(invocation["payload"]["tool"], "get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")
        self.assertEqual(decision["payload"]["function_call_id"], "call_1")
        self.assertEqual(decision["payload"]["result"], "sunny in Paris")
        self.assertTrue(decision["payload"]["success"])
        self.assertEqual(decision["payload"]["durationMs"], 42)
        self.assertEqual(decision["payload"]["decision"], "allow")

    def test_failing_tool_reports_failed_decision(self):
        state, sink, errors = make_state()
        state.on_before_invocation(before_inv())
        state.on_before_tool_call(before_tool())
        state.on_after_tool_call(after_tool(
            exception=RuntimeError("weather service down")))
        state.on_after_invocation(after_inv())
        state.flush()

        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        payload = decisions[0]["payload"]
        self.assertEqual(payload["function_call_id"], "call_1")
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "weather service down")

    def test_missing_tool_use_id_falls_back_to_latest_pending(self):
        state, sink, errors = make_state()
        state.on_before_invocation(before_inv())
        state.on_before_tool_call(before_tool(tool_use_id=""))
        state.on_after_tool_call(after_tool(tool_use_id=""))
        state.flush()

        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertEqual(decisions[0]["payload"]["tool"], "get_weather")
        self.assertTrue(decisions[0]["payload"]["success"])

    def test_register_once_per_agent_name(self):
        state, sink, errors = make_state()
        state.on_before_invocation(before_inv("WeatherAgent"))
        state.on_before_invocation(before_inv("WeatherAgent"))
        state.on_before_invocation(before_inv("OtherAgent"))
        state.flush()
        self.assertEqual(
            [name for name, _, _ in sink.registrations],
            ["WeatherAgent", "OtherAgent"],
        )

    def test_mcp_tool_name_reported_verbatim(self):
        state, sink, errors = make_state()
        state.on_before_invocation(before_inv())
        state.on_before_tool_call(before_tool(
            name="mcp__github__search_repositories",
            tool_input={"query": "aagate"}))
        state.on_after_tool_call(after_tool(
            name="mcp__github__search_repositories",
            result={"content": [{"text": "[]"}], "status": "success",
                    "toolUseId": "call_1"}))
        state.flush()
        tools = [
            e["payload"]["tool"] for e in sink.events
            if e["eventType"] == "tool.invocation"
        ]
        self.assertEqual(tools, ["mcp__github__search_repositories"])

    def test_hooks_never_raise(self):
        sink = FakeSink()
        sink.register_failures = 1
        sink.send_failures = 100
        state, sink, errors = make_state(sink=sink)
        # None of these raise, even with a failing sink and garbage input.
        state.on_before_invocation(before_inv())
        state.on_before_tool_call(before_tool())
        state.on_after_tool_call(after_tool())
        state.on_after_invocation(after_inv())
        state.on_before_tool_call(SimpleNamespace())
        state.on_after_tool_call(SimpleNamespace())
        state.on_before_invocation(SimpleNamespace())
        state.flush()
        self.assertTrue(any("registration failed" in e for e in errors))

    def test_periodic_heartbeat_while_invocation_is_active(self):
        import time as _time

        state, sink, errors = make_state(heartbeat_interval_seconds=0.05)
        state.on_before_invocation(before_inv())
        _time.sleep(0.25)
        state.on_after_invocation(after_inv())
        state.flush()
        messages = [
            e["payload"]["message"] for e in sink.events
            if e["eventType"] == "agent.heartbeat"
        ]
        self.assertIn("Run started.", messages)
        self.assertIn("Run active.", messages)
        self.assertIn("Run finished.", messages)

    def test_create_aagate_hooks_returns_provider_and_state(self):
        provider, state = create_aagate_hooks(
            "http://localhost:9002", sink=FakeSink(),
            on_error=lambda message: None,
        )
        self.assertIs(state, provider.state)
        # Without strands installed the registry import fails; with it
        # installed the provider registers four callbacks (covered by
        # the real-wiring tests).
        try:
            import strands  # noqa: F401
        except ImportError:
            with self.assertRaises(ImportError):
                provider.register_hooks(object())
        else:
            from strands.hooks import HookRegistry

            registry = HookRegistry()
            provider.register_hooks(registry)
            # Four event types subscribed: before/after invocation and
            # before/after tool call.
            self.assertEqual(len(registry._registered_callbacks), 4)


if __name__ == "__main__":
    unittest.main()
