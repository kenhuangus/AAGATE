"""Unit tests for the Bedrock wrapper. Offline, no AWS account: the
trace stream is a recorded/fake ``invoke_agent`` completion stream
shaped exactly per the boto3 1.44.13 service model for
``bedrock-agent-runtime`` (verified 2026-11-28 by introspection).
Run from this directory:

    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_aws.bedrock_wrapper import (  # noqa: E402
    AagateBedrockTracer,
    describe_invocation,
    describe_observation,
    run_bedrock_with_aagate,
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
        self.registrations.append((name, model, version))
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


def trace_part(trace, agent_name="WeatherAgent", agent_id="AGENT123",
               alias="TSTALIASID", version="DRAFT", session_id="session-1"):
    return {
        "agentId": agent_id,
        "agentName": agent_name,
        "agentAliasId": alias,
        "agentVersion": version,
        "sessionId": session_id,
        "trace": trace,
    }


def orchestration(invocation=None, observation=None, rationale=None):
    inner = {}
    if invocation is not None:
        inner["invocationInput"] = invocation
    if observation is not None:
        inner["observation"] = observation
    if rationale is not None:
        inner["rationale"] = {"text": rationale, "traceId": "trace-r"}
    return {"orchestrationTrace": inner}


def action_group_invocation(function="getWeather", group="WeatherActions",
                            parameters=None, trace_id="trace-1"):
    return {
        "actionGroupInvocationInput": {
            "actionGroupName": group,
            "function": function,
            "apiPath": "/weather",
            "verb": "GET",
            "parameters": parameters if parameters is not None else [
                {"name": "city", "type": "string", "value": "Paris"}
            ],
        },
        "traceId": trace_id,
    }


def action_group_observation(text="sunny in Paris", trace_id="trace-1"):
    return {
        "actionGroupInvocationOutput": {"text": text},
        "traceId": trace_id,
    }


def kb_invocation(query="rain in Paris", kb_id="KB123", trace_id="trace-2"):
    return {
        "knowledgeBaseLookupInput": {"knowledgeBaseId": kb_id, "text": query},
        "traceId": trace_id,
    }


def kb_observation(trace_id="trace-2"):
    return {
        "knowledgeBaseLookupOutput": {
            "retrievedReferences": [
                {"content": {"text": "Paris averages 12 rainy days in March."}},
                {"content": {"text": "Umbrellas advised."}},
            ]
        },
        "traceId": trace_id,
    }


def fake_stream():
    """A recorded invoke_agent completion stream: one action-group
    call, one knowledge-base lookup, then the final response."""
    return [
        {"chunk": {"bytes": b"The weather in Paris is "}},
        {"trace": trace_part(orchestration(invocation=action_group_invocation()))},
        {"trace": trace_part(orchestration(observation=action_group_observation()))},
        {"trace": trace_part(orchestration(invocation=kb_invocation()))},
        {"trace": trace_part(orchestration(observation=kb_observation()))},
        {"trace": trace_part(orchestration(
            observation={"finalResponse": {"text": "Sunny in Paris."},
                         "traceId": "trace-3"}))},
        {"chunk": {"bytes": b"sunny."}},
    ]


def make_tracer(sink=None, **options):
    sink = sink if sink is not None else FakeSink()
    errors = []
    options.setdefault("heartbeat_interval_seconds", 3600.0)
    tracer = AagateBedrockTracer(
        "http://localhost:9002",
        agent_id="AGENT123",
        agent_alias_id="TSTALIASID",
        sink=sink,
        on_error=errors.append,
        **options,
    )
    return tracer, sink, errors


class DescribeTests(unittest.TestCase):
    def test_describe_action_group_invocation(self):
        tool, target, extra = describe_invocation(action_group_invocation())
        self.assertEqual(tool, "WeatherActions.getWeather")
        self.assertEqual(target, "Paris")
        self.assertEqual(extra, {})

    def test_describe_kb_invocation(self):
        tool, target, extra = describe_invocation(kb_invocation())
        self.assertEqual(tool, "knowledge-base-lookup")
        self.assertEqual(target, "rain in Paris")
        self.assertEqual(extra, {"knowledgeBaseId": "KB123"})

    def test_describe_code_interpreter_invocation(self):
        tool, target, extra = describe_invocation({
            "codeInterpreterInvocationInput": {"code": "print(2 + 2)\nprint('done')"},
            "traceId": "trace-9",
        })
        self.assertEqual(tool, "code-interpreter")
        self.assertEqual(target, "print(2 + 2)")

    def test_describe_collaborator_invocation(self):
        tool, target, extra = describe_invocation({
            "agentCollaboratorInvocationInput": {
                "agentCollaboratorName": "BookingAgent",
                "input": {"text": "book a flight to Paris"},
            },
            "traceId": "trace-9",
        })
        self.assertEqual(tool, "collaborator/BookingAgent")
        self.assertEqual(target, "book a flight to Paris")

    def test_describe_action_group_observation(self):
        tool, result, success, error, _ = describe_observation(
            action_group_observation())
        self.assertEqual(tool, "action-group")
        self.assertEqual(result, "sunny in Paris")
        self.assertTrue(success)
        self.assertIsNone(error)

    def test_describe_kb_observation(self):
        tool, result, success, error, _ = describe_observation(kb_observation())
        self.assertEqual(tool, "knowledge-base-lookup")
        self.assertIn("retrieved 2 references", result)
        self.assertIn("12 rainy days", result)
        self.assertTrue(success)

    def test_describe_code_interpreter_error(self):
        tool, result, success, error, _ = describe_observation({
            "codeInterpreterInvocationOutput": {
                "executionError": "NameError: x is not defined",
            },
            "traceId": "trace-9",
        })
        self.assertFalse(success)
        self.assertEqual(error, "NameError: x is not defined")


class TracerTests(unittest.TestCase):
    def test_full_stream_reports_both_tool_calls(self):
        tracer, sink, errors = make_tracer()
        text = b"".join(
            event["chunk"]["bytes"]
            for event in tracer.wrap_completion(iter(fake_stream()))
            if "chunk" in event
        )
        self.assertEqual(text, b"The weather in Paris is sunny.")
        self.assertEqual(errors, [])
        self.assertEqual(
            sink.registrations, [("WeatherAgent", "unknown", "DRAFT")]
        )
        kinds = [e["eventType"] for e in sink.events]
        self.assertEqual(kinds.count("agent.heartbeat"), 2)  # started + finished
        self.assertEqual(kinds.count("tool.invocation"), 2)
        self.assertEqual(kinds.count("tool.decision"), 2)

        invocation = next(
            e for e in sink.events
            if e["eventType"] == "tool.invocation"
            and e["payload"]["tool"] == "WeatherActions.getWeather"
        )
        decision = next(
            e for e in sink.events
            if e["eventType"] == "tool.decision"
            and e["payload"]["tool"] == "WeatherActions.getWeather"
        )
        self.assertEqual(invocation["payload"]["target"], "Paris")
        # The join key lives on the decision (same rule as the GCP
        # adapter: the core tool.invocation builder carries no id).
        self.assertEqual(decision["payload"]["function_call_id"], "trace-1")
        self.assertEqual(decision["payload"]["result"], "sunny in Paris")
        self.assertTrue(decision["payload"]["success"])
        self.assertEqual(decision["payload"]["decision"], "allow")
        self.assertIn("durationMs", decision["payload"])

        kb_decision = next(
            e for e in sink.events
            if e["eventType"] == "tool.decision"
            and e["payload"]["tool"] == "knowledge-base-lookup"
        )
        self.assertEqual(kb_decision["payload"]["function_call_id"], "trace-2")
        self.assertIn("retrieved 2 references", kb_decision["payload"]["result"])
        self.assertEqual(kb_decision["payload"]["knowledgeBaseId"], "KB123")
        # The final response is the agent's answer, not a tool call.
        self.assertNotIn("finalResponse", str(sink.events))

    def test_wrap_yields_events_unchanged(self):
        tracer, sink, errors = make_tracer()
        stream = fake_stream()
        seen = list(tracer.wrap_completion(iter(stream)))
        self.assertEqual(seen, stream)
        self.assertEqual(errors, [])

    def test_observation_without_invocation_still_reports(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part(orchestration(
                observation=action_group_observation()))},
        ])))
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertEqual(decisions[0]["payload"]["tool"], "action-group")
        self.assertEqual(decisions[0]["payload"]["function_call_id"], "trace-1")

    def test_missing_trace_id_falls_back_to_latest_pending(self):
        tracer, sink, errors = make_tracer()
        invocation = action_group_invocation()
        del invocation["traceId"]
        observation = action_group_observation()
        del observation["traceId"]
        list(tracer.wrap_completion(iter([
            {"trace": trace_part(orchestration(invocation=invocation))},
            {"trace": trace_part(orchestration(observation=observation))},
        ])))
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertEqual(decisions[0]["payload"]["tool"], "WeatherActions.getWeather")
        self.assertEqual(decisions[0]["payload"]["result"], "sunny in Paris")

    def test_failure_trace_with_pending_call_reports_failed_decision(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part(orchestration(
                invocation=action_group_invocation()))},
            {"trace": trace_part({"failureTrace": {
                "failureReason": "Lambda timed out",
                "failureCode": 400,
                "traceId": "trace-1",
            }})},
        ])))
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertFalse(decisions[0]["payload"]["success"])
        self.assertEqual(decisions[0]["payload"]["error"], "Lambda timed out")

    def test_failure_trace_without_pending_call_reports_anomaly(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part({"failureTrace": {
                "failureReason": "agent step failed",
                "traceId": "trace-9",
            }})},
        ])))
        anomalies = [
            e for e in sink.events if e["eventType"] == "agent.anomaly.detected"
        ]
        self.assertEqual(len(anomalies), 1)
        self.assertIn("agent step failed", anomalies[0]["payload"]["message"])

    def test_guardrail_intervened_reports_policy_violation(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part({"guardrailTrace": {
                "action": "INTERVENED",
                "traceId": "trace-9",
            }})},
            {"trace": trace_part({"guardrailTrace": {
                "action": "NONE",
                "traceId": "trace-10",
            }})},
        ])))
        violations = [
            e for e in sink.events if e["eventType"] == "policy.violation"
        ]
        self.assertEqual(len(violations), 1)

    def test_rationale_and_model_events_are_ignored(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part(orchestration(rationale="I will check the weather"))},
            {"trace": trace_part({"preProcessingTrace": {
                "modelInvocationInput": {"traceId": "trace-0"}}})},
            {"trace": trace_part({"postProcessingTrace": {
                "modelInvocationInput": {"traceId": "trace-8"}}})},
        ])))
        self.assertEqual(
            [e["eventType"] for e in sink.events],
            ["agent.heartbeat", "agent.heartbeat"],
        )
        self.assertEqual(errors, [])

    def test_malformed_events_never_raise(self):
        tracer, sink, errors = make_tracer()
        events = [
            {},
            {"trace": None},
            {"trace": {"trace": None}},
            {"trace": {"trace": {"orchestrationTrace": {"invocationInput": None}}}},
            {"trace": {"trace": {"orchestrationTrace": {"observation": {"foo": 1}}}}},
            "not-a-dict",
        ]
        list(tracer.wrap_completion(iter(events)))
        self.assertEqual(errors, [])

    def test_telemetry_failures_never_raise(self):
        sink = FakeSink()
        sink.register_failures = 1
        sink.send_failures = 100
        tracer, sink, errors = make_tracer(sink=sink)
        list(tracer.wrap_completion(iter(fake_stream())))
        # Registration failed, so events are dropped with a log — but the
        # stream still yields every event and nothing raises.
        self.assertEqual(sink.events, [])
        self.assertTrue(any("registration failed" in e for e in errors))

    def test_collaborator_call_is_reported(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part(orchestration(invocation={
                "agentCollaboratorInvocationInput": {
                    "agentCollaboratorName": "BookingAgent",
                    "input": {"text": "book a flight to Paris"},
                },
                "traceId": "trace-5",
            }))},
            {"trace": trace_part(orchestration(observation={
                "agentCollaboratorInvocationOutput": {
                    "agentCollaboratorName": "BookingAgent",
                    "output": {"text": "Flight booked."},
                },
                "traceId": "trace-5",
            }))},
        ])))
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertEqual(decisions[0]["payload"]["tool"], "collaborator/BookingAgent")
        self.assertEqual(decisions[0]["payload"]["result"], "Flight booked.")

    def test_code_interpreter_error_reports_failed_decision(self):
        tracer, sink, errors = make_tracer()
        list(tracer.wrap_completion(iter([
            {"trace": trace_part(orchestration(invocation={
                "codeInterpreterInvocationInput": {"code": "x = 1/0"},
                "traceId": "trace-6",
            }))},
            {"trace": trace_part(orchestration(observation={
                "codeInterpreterInvocationOutput": {
                    "executionError": "ZeroDivisionError",
                },
                "traceId": "trace-6",
            }))},
        ])))
        decisions = [e for e in sink.events if e["eventType"] == "tool.decision"]
        self.assertEqual(len(decisions), 1)
        self.assertFalse(decisions[0]["payload"]["success"])
        self.assertEqual(decisions[0]["payload"]["error"], "ZeroDivisionError")

    def test_periodic_heartbeat_while_run_is_active(self):
        import time as _time

        tracer, sink, errors = make_tracer(heartbeat_interval_seconds=0.05)
        tracer.process_event({"trace": trace_part(orchestration(
            invocation=action_group_invocation()))})
        _time.sleep(0.25)
        tracer.finish()
        heartbeats = [
            e for e in sink.events if e["eventType"] == "agent.heartbeat"
        ]
        messages = [e["payload"]["message"] for e in heartbeats]
        self.assertIn("Run started.", messages)
        self.assertIn("Run active.", messages)
        self.assertIn("Run finished.", messages)


class RunBedrockTests(unittest.TestCase):
    def test_run_calls_invoke_agent_with_enable_trace(self):
        calls = []

        class FakeClient:
            def invoke_agent(self, **kwargs):
                calls.append(kwargs)
                return {"completion": iter(fake_stream()), "sessionId": "session-1"}

        sink = FakeSink()
        errors = []
        stream = run_bedrock_with_aagate(
            FakeClient(), "AGENT123", "TSTALIASID", "session-1",
            "What is the weather in Paris?", "http://localhost:9002",
            sink=sink, on_error=errors.append,
            heartbeat_interval_seconds=3600.0,
        )
        text = b"".join(
            event["chunk"]["bytes"] for event in stream if "chunk" in event
        )
        self.assertEqual(text, b"The weather in Paris is sunny.")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["agentId"], "AGENT123")
        self.assertEqual(calls[0]["agentAliasId"], "TSTALIASID")
        self.assertEqual(calls[0]["sessionId"], "session-1")
        self.assertTrue(calls[0]["enableTrace"])
        self.assertEqual(errors, [])
        self.assertEqual(
            [e["eventType"] for e in sink.events].count("tool.invocation"), 2
        )

    def test_client_error_propagates(self):
        class FailingClient:
            def invoke_agent(self, **kwargs):
                raise RuntimeError("AccessDenied")

        with self.assertRaises(RuntimeError):
            run_bedrock_with_aagate(
                FailingClient(), "AGENT123", "TSTALIASID", "session-1",
                "hi", "http://localhost:9002", sink=FakeSink(),
            )

    def test_missing_completion_finishes_quietly(self):
        class EmptyClient:
            def invoke_agent(self, **kwargs):
                return {"sessionId": "session-1"}

        stream = run_bedrock_with_aagate(
            EmptyClient(), "AGENT123", "TSTALIASID", "session-1",
            "hi", "http://localhost:9002", sink=FakeSink(),
        )
        self.assertEqual(list(stream), [])


if __name__ == "__main__":
    unittest.main()
