"""Unit tests for the Foundry run-steps poller. Offline, no Azure
account, no SDK install: the poller is driven with recorded run-step
JSON fixtures and a fake telemetry sink. Run from this directory:

    python3 -m unittest discover -s tests -v
"""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_microsoft.foundry_run_steps import (  # noqa: E402
    AagateFoundryPoller,
    describe_step_tool_call,
    parse_run_steps_response,
)
from test_sk_filter import FakeSink  # noqa: E402


def load_fixture(name):
    path = os.path.join(os.path.dirname(__file__), "fixtures", name)
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


class DescribeStepToolCallTests(unittest.TestCase):
    def test_function_call(self):
        tool, target, result, error = describe_step_tool_call(
            {"id": "call_1", "type": "function",
             "function": {"name": "get_weather", "arguments": '{"city": "Paris"}'}}
        )
        self.assertEqual(tool, "get_weather")
        self.assertEqual(target, "Paris")
        self.assertEqual(result, "ok")  # run steps carry no function output
        self.assertIsNone(error)

    def test_mcp_call(self):
        tool, target, result, _ = describe_step_tool_call(
            {"id": "call_4", "type": "mcp", "name": "search_repositories",
             "arguments": '{"query": "aagate"}', "output": "[]",
             "server_label": "github"}
        )
        self.assertEqual(tool, "mcp.github.search_repositories")
        self.assertEqual(target, "aagate")
        self.assertEqual(result, "[]")

    def test_code_interpreter_call(self):
        tool, target, result, _ = describe_step_tool_call(
            {"id": "call_2", "type": "code_interpreter",
             "code_interpreter": {"input": "1 + 1",
                                  "outputs": [{"type": "logs", "logs": "2"}]}}
        )
        self.assertEqual(tool, "code_interpreter")
        self.assertEqual(target, "1 + 1")
        self.assertEqual(result, "2")

    def test_file_search_call_empty_object(self):
        # The SDK model says file_search is always an empty object
        # ("for now"), so the target/result fall back gracefully.
        tool, target, result, _ = describe_step_tool_call(
            {"id": "call_3", "type": "file_search", "file_search": {}}
        )
        self.assertEqual(tool, "file_search")
        self.assertEqual(target, "file_search")
        self.assertEqual(result, "0 result(s)")

    def test_bing_grounding_call(self):
        tool, target, result, _ = describe_step_tool_call(
            {"id": "call_5", "type": "bing_grounding",
             "bing_grounding": {"requesturl": "https://www.bing.com/search?q=Paris",
                                "response": "Sunny, 21C."}}
        )
        self.assertEqual(tool, "bing_grounding")
        self.assertEqual(target, "https://www.bing.com/search?q=Paris")
        self.assertEqual(result, "Sunny, 21C.")

    def test_azure_function_call(self):
        tool, target, result, _ = describe_step_tool_call(
            {"id": "call_21", "type": "azure_function",
             "azure_function": {"name": "WeatherLookup",
                                "arguments": '{"city": "Nowhere"}',
                                "output": "storm"}}
        )
        self.assertEqual(tool, "azure_function.WeatherLookup")
        self.assertEqual(target, "Nowhere")
        self.assertEqual(result, "storm")

    def test_unknown_type_reported_not_dropped(self):
        tool, _, _, _ = describe_step_tool_call(
            {"id": "call_9", "type": "deep_research", "output": "done"}
        )
        self.assertEqual(tool, "deep_research")


class ParseRunStepsResponseTests(unittest.TestCase):
    def test_list_response_and_bare_list(self):
        payload = load_fixture("run_steps_completed.json")
        steps = parse_run_steps_response(payload)
        self.assertEqual(len(steps), 4)
        self.assertEqual(parse_run_steps_response(steps), steps)
        self.assertEqual(parse_run_steps_response({}), [])
        self.assertEqual(parse_run_steps_response(None), [])


class PollerTests(unittest.TestCase):
    def _poller(self, fixture_name, run=None):
        payload = load_fixture(fixture_name)
        steps = parse_run_steps_response(payload)
        sink = FakeSink()
        errors = []
        poller = AagateFoundryPoller(
            "http://localhost:9002",
            steps_fetcher=lambda thread_id, run_id: steps,
            run_fetcher=(lambda thread_id, run_id: run) if run is not None else None,
            name="WeatherAgent",
            sink=sink,
            on_error=errors.append,
        )
        return poller, sink, errors

    def test_completed_run_reports_all_tool_calls(self):
        poller, sink, errors = self._poller("run_steps_completed.json")
        counts = poller.poll_run("thread_1", "run_1")
        self.assertTrue(poller.flush())
        self.assertEqual(errors, [])
        # 5 tool calls across 3 tool_calls steps; the message_creation
        # step carries no tool call.
        self.assertEqual(counts["new_invocations"], 5)
        self.assertEqual(counts["new_decisions"], 5)
        self.assertEqual(counts["in_progress_steps"], 0)
        # The agent is registered under the step's agent id.
        self.assertEqual(sink.registrations, ["asst_weather"])
        invocations = [e for e in sink.events if e["eventType"] == "tool.invocation"]
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(invocations), 5)
        self.assertEqual(len(decisions), 5)
        tools = {e["payload"]["tool"] for e in invocations}
        self.assertEqual(
            tools,
            {"get_weather", "code_interpreter", "file_search",
             "mcp.github.search_repositories", "bing_grounding"},
        )
        # Every decision joins its invocation by function_call_id.
        inv_ids = {e["payload"].get("function_call_id") for e in invocations}
        dec_ids = {e["payload"]["function_call_id"] for e in decisions}
        self.assertEqual(inv_ids, dec_ids)
        for decision in decisions:
            self.assertTrue(decision["payload"]["success"])
            self.assertEqual(decision["payload"]["decision"], "allow")
            self.assertIn("run_step_id", decision["payload"])
        # Duration comes from the step timestamps (3 s for step_2).
        step2 = next(
            e for e in decisions
            if e["payload"]["function_call_id"] == "call_1"
        )
        self.assertEqual(step2["payload"]["durationMs"], 3000)

    def test_second_poll_is_idempotent(self):
        poller, sink, errors = self._poller("run_steps_completed.json")
        poller.poll_run("thread_1", "run_1")
        counts = poller.poll_run("thread_1", "run_1")
        self.assertTrue(poller.flush())
        self.assertEqual(counts, {"new_invocations": 0, "new_decisions": 0, "in_progress_steps": 0})
        kinds = [e["eventType"] for e in sink.events]
        self.assertEqual(kinds.count("tool.invocation"), 5)
        self.assertEqual(kinds.count("tool.decision"), 5)

    def test_in_progress_step_reports_invocation_only(self):
        poller, sink, errors = self._poller("run_steps_in_progress.json")
        counts = poller.poll_run("thread_2", "run_2")
        self.assertTrue(poller.flush())
        self.assertEqual(counts["new_invocations"], 1)
        self.assertEqual(counts["new_decisions"], 0)
        self.assertEqual(counts["in_progress_steps"], 1)
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("tool.invocation", kinds)
        self.assertNotIn("tool.decision", kinds)

    def test_failed_step_reports_failed_decisions(self):
        poller, sink, errors = self._poller("run_steps_failed.json")
        counts = poller.poll_run("thread_3", "run_3")
        self.assertTrue(poller.flush())
        self.assertEqual(counts["new_invocations"], 2)
        self.assertEqual(counts["new_decisions"], 2)
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 2)
        for decision in decisions:
            payload = decision["payload"]
            self.assertFalse(payload["success"])
            self.assertEqual(payload["error"], "The function get_weather failed.")
        tools = {e["payload"]["tool"] for e in decisions}
        self.assertEqual(tools, {"get_weather", "azure_function.WeatherLookup"})

    def test_fetch_failure_never_raises(self):
        sink = FakeSink()
        errors = []
        poller = AagateFoundryPoller(
            "http://localhost:9002",
            steps_fetcher=lambda thread_id, run_id: (_ for _ in ()).throw(
                RuntimeError("network down")
            ),
            sink=sink,
            on_error=errors.append,
        )
        counts = poller.poll_run("thread_1", "run_1")
        self.assertEqual(counts, {"new_invocations": 0, "new_decisions": 0, "in_progress_steps": 0})
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)

    def test_poll_until_terminal_returns_run_status(self):
        poller, sink, errors = self._poller(
            "run_steps_completed.json", run={"status": "completed"}
        )
        status = poller.poll_until_terminal(
            "thread_1", "run_1", interval_seconds=0.01, timeout_seconds=5
        )
        self.assertEqual(status, "completed")
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("agent.heartbeat", kinds)  # run started / finished
        self.assertIn("tool.decision", kinds)

    def test_poll_until_terminal_times_out(self):
        poller, sink, errors = self._poller(
            "run_steps_in_progress.json", run={"status": "in_progress"}
        )
        status = poller.poll_until_terminal(
            "thread_1", "run_1", interval_seconds=0.01, timeout_seconds=0.05
        )
        self.assertEqual(status, "timeout")


if __name__ == "__main__":
    unittest.main()
