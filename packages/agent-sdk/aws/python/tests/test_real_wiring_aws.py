"""Real-wiring tests: a real Strands ``Agent`` + stub model, and a
real botocore event stream, drive the AWS adapter end to end.
Offline, no AWS account, no model API key.

* Strands: a stub ``Model`` returns scripted stream events and the
  sink records events. Skipped unless ``strands-agents`` is installed
  (``pip install -e ".[strands]"`` from packages/agent-sdk/aws/python,
  version pinned to 1.68.0).
* Bedrock: trace/chunk messages are encoded as real binary
  event-stream frames and decoded by botocore's own ``EventStream``
  parser, so the tracer consumes exactly the dicts a live
  ``invoke_agent`` call yields. Skipped unless ``boto3`` is installed
  (``pip install -e ".[bedrock]"``, version pinned to 1.44.13).

Run from this directory with the AWS venv on PATH, or:

    python3 -m unittest discover -s tests -v
"""

import base64
import io
import json
import os
import struct
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from test_bedrock_wrapper import FakeSink, fake_stream  # noqa: E402

try:
    import boto3  # noqa: F401
except ImportError:
    boto3 = None

try:
    import strands  # noqa: F401
except ImportError:
    strands = None


# ---------------------------------------------------------------------------
# Bedrock: binary event-stream encoding + botocore decoding
# ---------------------------------------------------------------------------

def _encode_header(name: str, value: str) -> bytes:
    name_bytes = name.encode()
    value_bytes = value.encode()
    return (
        struct.pack("B", len(name_bytes))
        + name_bytes
        + struct.pack("B", 7)
        + struct.pack(">H", len(value_bytes))
        + value_bytes
    )


def _encode_message(event_type: str, payload: bytes) -> bytes:
    from botocore.eventstream import crc32

    headers = b"".join(
        [
            _encode_header(":message-type", "event"),
            _encode_header(":event-type", event_type),
            _encode_header(":content-type", "application/json"),
        ]
    )
    total_length = 12 + len(headers) + len(payload) + 4
    prelude = struct.pack(">II", total_length, len(headers))
    message_without_crc = (
        prelude + struct.pack(">I", crc32(prelude)) + headers + payload
    )
    return message_without_crc + struct.pack(">I", crc32(message_without_crc))


class _RawStream:
    """A botocore streaming body over in-memory bytes."""

    def __init__(self, data: bytes) -> None:
        self._io = io.BytesIO(data)

    def stream(self, chunk_size: int = 1024):
        while True:
            chunk = self._io.read(chunk_size)
            if not chunk:
                break
            yield chunk


def _botocore_event_stream(messages: list[bytes]):
    """Decode binary event-stream frames with botocore's own parser."""
    from botocore.eventstream import EventStream
    from botocore.parsers import EventStreamJSONParser

    client = boto3.client(
        "bedrock-agent-runtime",
        region_name="us-east-1",
        aws_access_key_id="test",
        aws_secret_access_key="test",
    )
    operation = client.meta.service_model.operation_model("InvokeAgent")
    output_shape = operation.output_shape.members["completion"]
    return EventStream(
        _RawStream(b"".join(messages)),
        output_shape,
        EventStreamJSONParser(),
        "InvokeAgent",
    )


@unittest.skipUnless(boto3, "boto3 not installed")
class BedrockRealWiringTests(unittest.TestCase):
    def test_binary_event_stream_reports_tool_call(self):
        from aagate_aws.bedrock_wrapper import run_bedrock_with_aagate

        # One trace event + one chunk, encoded as the binary frames a
        # live invoke_agent response carries, then decoded by botocore.
        trace_part = {
            "agentId": "AGENT123",
            "agentName": "WeatherAgent",
            "agentAliasId": "TSTALIASID",
            "agentVersion": "DRAFT",
            "sessionId": "session-1",
            "trace": {
                "orchestrationTrace": {
                    "invocationInput": {
                        "actionGroupInvocationInput": {
                            "actionGroupName": "WeatherActions",
                            "function": "getWeather",
                            "parameters": [
                                {"name": "city", "type": "string", "value": "Paris"}
                            ],
                        },
                        "traceId": "trace-1",
                    }
                }
            },
        }
        chunk_payload = json.dumps(
            {"bytes": base64.b64encode(b"sunny.").decode()}
        ).encode()
        completion = _botocore_event_stream(
            [
                _encode_message("trace", json.dumps(trace_part).encode()),
                _encode_message("chunk", chunk_payload),
            ]
        )

        class FakeClient:
            def invoke_agent(self, **kwargs):
                self.calls = [kwargs]
                return {"completion": completion, "sessionId": "session-1"}

        client = FakeClient()
        sink = FakeSink()
        errors = []
        events = list(
            run_bedrock_with_aagate(
                client, "AGENT123", "TSTALIASID", "session-1",
                "What is the weather in Paris?", "http://localhost:9002",
                sink=sink, on_error=errors.append,
                heartbeat_interval_seconds=3600.0,
            )
        )
        # The decoded stream is what the tracer saw: a trace event and
        # a chunk event, in exactly boto3's parsed shapes.
        self.assertEqual([sorted(e) for e in events], [["trace"], ["chunk"]])
        self.assertEqual(events[1]["chunk"]["bytes"], b"sunny.")
        self.assertTrue(client.calls[0]["enableTrace"])
        self.assertEqual(errors, [])
        # boto3 1.44.13's service model has no agentName member on
        # TracePart, so botocore drops it when parsing the stream and
        # the run registers under bedrock-agent-<agentId>. (Hand-fed
        # trace dicts that carry agentName use it — see the unit
        # tests.)
        self.assertEqual(
            sink.registrations, [("bedrock-agent-AGENT123", "unknown", "DRAFT")]
        )
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("tool.invocation", kinds)
        # The stream ends after the invocation with no observation, so
        # no decision is emitted — only the invocation and heartbeats.
        self.assertNotIn("tool.decision", kinds)

    def test_recorded_stream_decodes_through_botocore(self):
        """The recorded fake stream used by the unit tests has the
        same shapes botocore yields for a live response."""
        from aagate_aws.bedrock_wrapper import AagateBedrockTracer

        messages = []
        for event in fake_stream():
            if "trace" in event:
                messages.append(
                    _encode_message("trace", json.dumps(event["trace"]).encode())
                )
            elif "chunk" in event:
                messages.append(
                    _encode_message(
                        "chunk",
                        json.dumps(
                            {"bytes": base64.b64encode(
                                event["chunk"]["bytes"]).decode()}
                        ).encode(),
                    )
                )
        sink = FakeSink()
        tracer = AagateBedrockTracer(
            "http://localhost:9002", sink=sink,
            heartbeat_interval_seconds=3600.0,
        )
        text = b"".join(
            event["chunk"]["bytes"]
            for event in tracer.wrap_completion(_botocore_event_stream(messages))
            if "chunk" in event
        )
        self.assertEqual(text, b"The weather in Paris is sunny.")
        kinds = [e["eventType"] for e in sink.events]
        self.assertEqual(kinds.count("tool.invocation"), 2)
        self.assertEqual(kinds.count("tool.decision"), 2)


# ---------------------------------------------------------------------------
# Strands: real Agent + stub model
# ---------------------------------------------------------------------------

@unittest.skipUnless(strands, "strands-agents not installed")
class StrandsRealWiringTests(unittest.TestCase):
    def test_agent_with_stub_model_reports_tool_call(self):
        from strands import Agent, tool
        from strands.models.model import Model

        from aagate_aws.strands_hooks import create_aagate_hooks

        class StubModel(Model):
            """A Model returning scripted stream events: first a tool
            call, then a final text answer."""

            def __init__(self, steps):
                self._steps = list(steps)
                self._index = 0
                self.config = {}

            def update_config(self, **config):
                self.config.update(config)

            def get_config(self):
                return self.config

            async def structured_output(self, output_model, prompt, **kwargs):
                raise NotImplementedError("stub model has no structured output")

            async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
                step = self._steps[min(self._index, len(self._steps) - 1)]
                self._index += 1
                for event in step:
                    yield event

        @tool
        def get_weather(city: str) -> str:
            """Get the weather for a city."""
            return f"sunny in {city}"

        tool_turn = [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockStart": {"start": {"toolUse": {
                "toolUseId": "call_1", "name": "get_weather"}}}},
            {"contentBlockDelta": {"delta": {"toolUse": {
                "input": '{"city": "Paris"}'}}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "tool_use"}},
        ]
        text_turn = [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockStart": {"start": {}}},
            {"contentBlockDelta": {"delta": {"text": "Sunny in Paris."}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]

        sink = FakeSink()
        errors = []
        provider, state = create_aagate_hooks(
            "http://localhost:9002",
            name="WeatherAgent",
            model="stub-model",
            sink=sink,
            on_error=errors.append,
            heartbeat_interval_seconds=3600.0,
        )
        agent = Agent(
            model=StubModel([tool_turn, text_turn]),
            tools=[get_weather],
            hooks=[provider],
            name="WeatherAgent",
        )
        result = agent("What is the weather in Paris?")
        state.flush()

        self.assertIn("Sunny in Paris.", str(result))
        self.assertEqual(errors, [])
        self.assertEqual(sink.registrations, [("WeatherAgent", "stub-model", "strands-agents-1.68.0")])
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("agent.heartbeat", kinds)
        self.assertIn("tool.invocation", kinds)
        self.assertIn("tool.decision", kinds)
        invocation = next(
            e for e in sink.events if e["eventType"] == "tool.invocation"
        )
        decision = next(
            e for e in sink.events if e["eventType"] == "tool.decision"
        )
        self.assertEqual(invocation["payload"]["tool"], "get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")
        self.assertEqual(decision["payload"]["function_call_id"], "call_1")
        self.assertTrue(decision["payload"]["success"])
        self.assertIn("sunny in Paris", decision["payload"]["result"])

    def test_failing_tool_reports_failed_decision(self):
        from strands import Agent, tool
        from strands.models.model import Model

        from aagate_aws.strands_hooks import create_aagate_hooks

        class StubModel(Model):
            def __init__(self, steps):
                self._steps = list(steps)
                self._index = 0
                self.config = {}

            def update_config(self, **config):
                self.config.update(config)

            def get_config(self):
                return self.config

            async def structured_output(self, output_model, prompt, **kwargs):
                raise NotImplementedError("stub model has no structured output")

            async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
                step = self._steps[min(self._index, len(self._steps) - 1)]
                self._index += 1
                for event in step:
                    yield event

        @tool
        def fail_tool(city: str) -> str:
            """A tool that always fails."""
            raise RuntimeError("weather service down")

        tool_turn = [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockStart": {"start": {"toolUse": {
                "toolUseId": "call_2", "name": "fail_tool"}}}},
            {"contentBlockDelta": {"delta": {"toolUse": {
                "input": '{"city": "Paris"}'}}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "tool_use"}},
        ]
        text_turn = [
            {"messageStart": {"role": "assistant"}},
            {"contentBlockStart": {"start": {}}},
            {"contentBlockDelta": {"delta": {"text": "The tool failed."}}},
            {"contentBlockStop": {}},
            {"messageStop": {"stopReason": "end_turn"}},
        ]

        sink = FakeSink()
        errors = []
        provider, state = create_aagate_hooks(
            "http://localhost:9002",
            name="WeatherAgent",
            model="stub-model",
            sink=sink,
            on_error=errors.append,
            heartbeat_interval_seconds=3600.0,
        )
        agent = Agent(
            model=StubModel([tool_turn, text_turn]),
            tools=[fail_tool],
            hooks=[provider],
            name="WeatherAgent",
        )
        result = agent("What is the weather in Paris?")
        state.flush()

        self.assertIn("The tool failed.", str(result))
        self.assertEqual(errors, [])
        decisions = [
            e for e in sink.events if e["eventType"] == "tool.decision"
        ]
        self.assertEqual(len(decisions), 1)
        payload = decisions[0]["payload"]
        self.assertEqual(payload["function_call_id"], "call_2")
        self.assertFalse(payload["success"])
        self.assertEqual(payload["error"], "weather service down")


if __name__ == "__main__":
    unittest.main()
