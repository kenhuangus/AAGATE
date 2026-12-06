"""Real-wiring test: a real ADK Runner + stub model drives the AAGATE
callbacks end to end. Offline, no GCP account, no model API key: the
stub model returns scripted responses and the sink records events.

Skipped unless ``google-adk`` is installed (``pip install -e
".[adk]"`` from packages/agent-sdk/gcp/python, version pinned to
2.15.1). Run from this directory with the ADK venv on PATH, or:

    python3 -m unittest discover -s tests -v
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from test_aagate_callbacks import FakeSink  # noqa: E402

try:
    import google.adk  # noqa: F401
except ImportError:
    google_adk = None
else:
    google_adk = True


@unittest.skipUnless(google_adk, "google-adk not installed")
class RealWiringTests(unittest.IsolatedAsyncioTestCase):
    async def test_runner_with_stub_model_reports_tool_call(self):
        from google.adk.agents import LlmAgent
        from google.adk.models.base_llm import BaseLlm
        from google.adk.models.llm_request import LlmRequest
        from google.adk.models.llm_response import LlmResponse
        from google.adk.runners import Runner
        from google.adk.sessions import InMemorySessionService
        from google.adk.tools import FunctionTool
        from google.genai import types

        from aagate_gcp.aagate_callbacks import create_aagate_callbacks

        class StubModel(BaseLlm):
            """A BaseLlm returning scripted responses: first a function
            call, then a final text answer."""

            def __init__(self, steps):
                super().__init__(model="stub-model")
                self._steps = list(steps)
                self._index = 0

            async def generate_content_async(
                self, llm_request: LlmRequest, stream: bool = False
            ):
                step = self._steps[min(self._index, len(self._steps) - 1)]
                self._index += 1
                yield step

            def connect(self, llm_request: LlmRequest):
                raise NotImplementedError("stub model has no live connection")

        def get_weather(city: str) -> str:
            """Get the weather for a city."""
            return f"sunny in {city}"

        sink = FakeSink()
        errors = []
        callbacks, state = create_aagate_callbacks(
            "http://localhost:9002",
            name="WeatherAgent",
            model="stub-model",
            sink=sink,
            on_error=errors.append,
        )
        agent = LlmAgent(
            name="WeatherAgent",
            model=StubModel(
                [
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[
                                types.Part(
                                    function_call=types.FunctionCall(
                                        name="get_weather",
                                        args={"city": "Paris"},
                                        id="call_1",
                                    )
                                )
                            ],
                        )
                    ),
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[types.Part(text="Sunny in Paris.")],
                        )
                    ),
                ]
            ),
            tools=[FunctionTool(get_weather)],
            **callbacks,
        )
        session_service = InMemorySessionService()
        await session_service.create_session(
            app_name="aagate-test", user_id="user-1", session_id="session-1"
        )
        runner = Runner(
            app_name="aagate-test", agent=agent, session_service=session_service
        )
        events = []
        async for event in runner.run_async(
            user_id="user-1",
            session_id="session-1",
            new_message=types.Content(
                role="user", parts=[types.Part(text="Weather in Paris?")]
            ),
        ):
            events.append(event)
        await state.flush()
        state._stop_heartbeat()

        self.assertEqual(errors, [])
        self.assertEqual(sink.registrations, ["WeatherAgent"])
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("agent.heartbeat", kinds)
        self.assertIn("tool.invocation", kinds)
        self.assertIn("tool.decision", kinds)
        invocation = next(
            e for e in sink.events if e["eventType"] == "tool.invocation"
        )
        decision = next(e for e in sink.events if e["eventType"] == "tool.decision")
        self.assertEqual(invocation["payload"]["tool"], "get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")
        self.assertEqual(decision["payload"]["function_call_id"], "call_1")
        self.assertTrue(decision["payload"]["success"])
        self.assertIn("sunny in Paris", decision["payload"]["result"])
        self.assertGreaterEqual(len(events), 2)

    async def test_failing_tool_reports_failed_decision(self):
        from google.adk.agents import LlmAgent
        from google.adk.models.base_llm import BaseLlm
        from google.adk.models.llm_request import LlmRequest
        from google.adk.models.llm_response import LlmResponse
        from google.adk.runners import Runner
        from google.adk.sessions import InMemorySessionService
        from google.adk.tools import FunctionTool
        from google.genai import types

        from aagate_gcp.aagate_callbacks import create_aagate_callbacks

        class StubModel(BaseLlm):
            def __init__(self, steps):
                super().__init__(model="stub-model")
                self._steps = list(steps)
                self._index = 0

            async def generate_content_async(
                self, llm_request: LlmRequest, stream: bool = False
            ):
                step = self._steps[min(self._index, len(self._steps) - 1)]
                self._index += 1
                yield step

            def connect(self, llm_request: LlmRequest):
                raise NotImplementedError("stub model has no live connection")

        def fail_tool(city: str) -> str:
            """A tool that always fails."""
            raise RuntimeError("weather service down")

        sink = FakeSink()
        errors = []
        callbacks, state = create_aagate_callbacks(
            "http://localhost:9002",
            name="WeatherAgent",
            model="stub-model",
            sink=sink,
            on_error=errors.append,
        )
        agent = LlmAgent(
            name="WeatherAgent",
            model=StubModel(
                [
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[
                                types.Part(
                                    function_call=types.FunctionCall(
                                        name="fail_tool",
                                        args={"city": "Paris"},
                                        id="call_2",
                                    )
                                )
                            ],
                        )
                    ),
                    LlmResponse(
                        content=types.Content(
                            role="model",
                            parts=[types.Part(text="The tool failed.")],
                        )
                    ),
                ]
            ),
            tools=[FunctionTool(fail_tool)],
            **callbacks,
        )
        session_service = InMemorySessionService()
        await session_service.create_session(
            app_name="aagate-test", user_id="user-1", session_id="session-2"
        )
        runner = Runner(
            app_name="aagate-test", agent=agent, session_service=session_service
        )
        # A tool error re-raises out of the run once the error callbacks
        # have had their say (notify-only: our callback returns None, so
        # ADK propagates the failure as usual).
        with self.assertRaises(RuntimeError):
            async for _ in runner.run_async(
                user_id="user-1",
                session_id="session-2",
                new_message=types.Content(
                    role="user", parts=[types.Part(text="Weather in Paris?")]
                ),
            ):
                pass
        await state.flush()
        state._stop_heartbeat()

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
