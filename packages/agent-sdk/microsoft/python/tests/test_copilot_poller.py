"""Unit tests for the Copilot Studio Application Insights poller.
Offline, no Azure account, no SDK install: the poller is driven with
a fake LogsQueryClient returning recorded rows. Run from this
directory:

    python3 -m unittest discover -s tests -v
"""

import os
import sys
import time
import unittest
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_microsoft.copilot_poller import (  # noqa: E402
    CopilotPoller,
    default_kql,
    parse_logs_result,
    row_to_tool_call,
)
from test_sk_filter import FakeSink  # noqa: E402


def recorded_rows():
    """Recorded-shape App Insights customEvents rows: three tool
    calls in two conversations, one failed, one row with no tool
    name (skipped), one row with no conversation id (skipped)."""
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 600))
    earlier = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 900))
    return [
        {
            "timestamp": earlier,
            "name": "ToolExecution",
            "customDimensions": {
                "conversationId": "conv-1",
                "toolName": "lookup_order",
                "target": "order-123",
                "result": "shipped",
                "success": True,
            },
        },
        {
            "timestamp": now,
            "name": "ToolExecution",
            "customDimensions": {
                "conversationId": "conv-1",
                "toolName": "cancel_order",
                "result": "not permitted",
                "success": False,
            },
        },
        {
            "timestamp": now,
            "name": "ToolExecution",
            "customDimensions": {
                "conversationId": "conv-2",
                "actionName": "create_ticket",
                "topicName": "Support",
                "result": "ticket-9",
            },
        },
        {
            "timestamp": now,
            "name": "SessionStart",
            "customDimensions": {"conversationId": "conv-2"},
        },
        {
            "timestamp": now,
            "name": "ToolExecution",
            "customDimensions": {"toolName": "orphan_tool"},
        },
    ]


class FakeLogsTable:
    def __init__(self, rows):
        self.columns = [SimpleNamespace(name=name) for name in ("timestamp", "name", "customDimensions")]
        self.rows = [[row["timestamp"], row["name"], row["customDimensions"]] for row in rows]


class FakeLogsQueryClient:
    """Fake LogsQueryClient: returns recorded rows, records queries."""

    def __init__(self, rows):
        self.rows = rows
        self.queries = []
        self.failures = 0

    def query_workspace(self, workspace_id, query, timespan=None):
        self.queries.append((workspace_id, query, timespan))
        if self.failures > 0:
            self.failures -= 1
            raise RuntimeError("query failed")
        return SimpleNamespace(tables=[FakeLogsTable(self.rows)])


class ParseLogsResultTests(unittest.TestCase):
    def test_table_shape(self):
        result = SimpleNamespace(tables=[FakeLogsTable(recorded_rows())])
        rows = parse_logs_result(result)
        self.assertEqual(len(rows), 5)
        self.assertEqual(rows[0]["name"], "ToolExecution")
        self.assertEqual(rows[0]["customDimensions"]["toolName"], "lookup_order")

    def test_bare_list_passes_through(self):
        self.assertEqual(parse_logs_result(recorded_rows()), recorded_rows())
        self.assertEqual(parse_logs_result(None), [])
        self.assertEqual(parse_logs_result(SimpleNamespace(tables=[])), [])


class RowToToolCallTests(unittest.TestCase):
    def test_maps_tool_name_target_result_success(self):
        call = row_to_tool_call(recorded_rows()[0])
        self.assertIsNotNone(call)
        assert call is not None
        self.assertEqual(call.conversation_id, "conv-1")
        self.assertEqual(call.tool, "lookup_order")
        self.assertEqual(call.target, "order-123")
        self.assertEqual(call.result, "shipped")
        self.assertTrue(call.success)

    def test_failed_call_and_action_name_fallback(self):
        failed = row_to_tool_call(recorded_rows()[1])
        assert failed is not None
        self.assertFalse(failed.success)
        self.assertEqual(failed.result, "not permitted")
        action = row_to_tool_call(recorded_rows()[2])
        assert action is not None
        self.assertEqual(action.tool, "create_ticket")
        self.assertEqual(action.target, "Support")  # topicName fallback
        self.assertTrue(action.success)  # no success field -> assume success

    def test_rows_without_tool_or_conversation_are_skipped(self):
        self.assertIsNone(row_to_tool_call(recorded_rows()[3]))
        self.assertIsNone(row_to_tool_call(recorded_rows()[4]))
        self.assertIsNone(row_to_tool_call({"timestamp": "x", "name": "y"}))

    def test_event_name_as_tool_opt_in(self):
        row = {
            "timestamp": "2026-11-28T21:00:00Z",
            "name": "lookup_order",
            "customDimensions": {"conversationId": "conv-9"},
        }
        self.assertIsNone(row_to_tool_call(row))
        call = row_to_tool_call(row, event_name_as_tool=True)
        assert call is not None
        self.assertEqual(call.tool, "lookup_order")

    def test_default_kql_is_broad_and_documented(self):
        kql = default_kql()
        self.assertIn("customEvents", kql)
        self.assertIn("conversationId", kql)


class PollerTests(unittest.TestCase):
    def _poller(self, rows=None):
        client = FakeLogsQueryClient(rows if rows is not None else recorded_rows())
        sink = FakeSink()
        errors = []
        poller = CopilotPoller(
            "http://localhost:9002",
            query_client=client,
            workspace_id="ws-1",
            name="Support Agent",
            sink=sink,
            on_error=errors.append,
        )
        return poller, client, sink, errors

    def test_poll_once_reports_pairs_with_lag(self):
        poller, client, sink, errors = self._poller()
        counts = poller.poll_once()
        self.assertTrue(poller.flush())
        self.assertEqual(errors, [])
        self.assertEqual(counts, {"new_calls": 3, "skipped_rows": 2})
        self.assertEqual(sink.registrations, ["Support Agent"])
        invocations = [e for e in sink.events if e["eventType"] == "tool.invocation"]
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(invocations), 3)
        self.assertEqual(len(decisions), 3)
        # Invocation before decision, same call id, same tool.
        for invocation, decision in zip(invocations, decisions):
            self.assertEqual(
                invocation["payload"]["function_call_id"],
                decision["payload"]["function_call_id"],
            )
        # The delay is visible on every event.
        for event in sink.events:
            if event["eventType"] in ("tool.invocation", "tool.decision"):
                payload = event["payload"]
                self.assertEqual(payload["source"], "copilot-studio-app-insights")
                self.assertIn("conversationId", payload)
                self.assertIn("sourceTimestamp", payload)
                self.assertIsInstance(payload["ingestLagMs"], int)
                self.assertGreaterEqual(payload["ingestLagMs"], 0)
        failed = next(
            e for e in decisions if e["payload"]["tool"] == "cancel_order"
        )
        self.assertFalse(failed["payload"]["success"])
        self.assertEqual(failed["payload"]["error"], "not permitted")

    def test_second_poll_is_idempotent(self):
        poller, client, sink, errors = self._poller()
        poller.poll_once()
        counts = poller.poll_once()
        self.assertTrue(poller.flush())
        self.assertEqual(counts, {"new_calls": 0, "skipped_rows": 5})
        kinds = [e["eventType"] for e in sink.events]
        self.assertEqual(kinds.count("tool.invocation"), 3)
        self.assertEqual(kinds.count("tool.decision"), 3)

    def test_query_failure_never_raises(self):
        poller, client, sink, errors = self._poller()
        client.failures = 1
        counts = poller.poll_once()
        self.assertEqual(counts, {"new_calls": 0, "skipped_rows": 0})
        self.assertEqual(sink.events, [])
        self.assertTrue(errors)


if __name__ == "__main__":
    unittest.main()
