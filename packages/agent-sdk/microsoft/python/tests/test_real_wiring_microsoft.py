"""Real-wiring tests: the adapter against the real Microsoft SDKs.

Offline, no Azure account, no model API key: the Semantic Kernel
test invokes a real ``Kernel`` plugin function through the filter;
the Agent Framework test runs a real ``Agent`` with a stub chat
client that returns a scripted function call, then a final answer;
the Foundry test parses the recorded run-step fixtures through the
real ``azure.ai.agents`` ``RunStep`` model.

Each test is skipped unless its SDK is installed (``pip install -e
".[sk]"``, ``".[agent-framework]"``, ``".[foundry]"`` from
packages/agent-sdk/microsoft/python, versions pinned). Run from this
directory with the venv on PATH, or:

    python3 -m unittest discover -s tests -v
"""

import asyncio
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from test_sk_filter import FakeSink  # noqa: E402

try:
    import semantic_kernel  # noqa: F401
except ImportError:
    semantic_kernel = None

try:
    import agent_framework  # noqa: F401
except ImportError:
    agent_framework = None

try:
    import azure.ai.agents  # noqa: F401
except ImportError:
    azure_ai_agents = None
else:
    azure_ai_agents = True


def load_fixture(name):
    path = os.path.join(os.path.dirname(__file__), "fixtures", name)
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


@unittest.skipUnless(semantic_kernel, "semantic-kernel not installed")
class SkRealWiringTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_kernel_invokes_plugin_through_filter(self):
        from semantic_kernel import Kernel
        from semantic_kernel.filters import FilterTypes
        from semantic_kernel.functions import KernelArguments, kernel_function

        from aagate_microsoft.sk_filter import create_aagate_sk_filter

        class WeatherPlugin:
            @kernel_function(name="get_weather")
            def get_weather(self, city: str) -> str:
                """Get the weather for a city."""
                return f"sunny in {city}"

        sink = FakeSink()
        errors = []
        filter_fn, state = create_aagate_sk_filter(
            "http://localhost:9002",
            name="WeatherAgent",
            model="stub-model",
            sink=sink,
            on_error=errors.append,
            heartbeat_interval_seconds=3600,
        )
        kernel = Kernel()
        kernel.add_plugin(WeatherPlugin(), plugin_name="tools")
        kernel.add_filter(FilterTypes.FUNCTION_INVOCATION, filter_fn)
        result = await kernel.invoke(
            plugin_name="tools",
            function_name="get_weather",
            arguments=KernelArguments(city="Paris"),
        )
        state.finish_run()
        self.assertTrue(state.flush())

        self.assertEqual(errors, [])
        self.assertEqual(str(result), "sunny in Paris")
        self.assertEqual(sink.registrations, ["WeatherAgent"])
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("agent.heartbeat", kinds)
        self.assertIn("tool.invocation", kinds)
        self.assertIn("tool.decision", kinds)
        invocation = next(e for e in sink.events if e["eventType"] == "tool.invocation")
        decision = next(e for e in sink.events if e["eventType"] == "tool.decision")
        self.assertEqual(invocation["payload"]["tool"], "tools.get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")
        self.assertEqual(
            invocation["payload"]["function_call_id"],
            decision["payload"]["function_call_id"],
        )
        self.assertTrue(decision["payload"]["success"])
        self.assertIn("sunny in Paris", decision["payload"]["result"])


@unittest.skipUnless(agent_framework, "agent-framework not installed")
class AgentFrameworkRealWiringTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_agent_runs_tool_through_middleware(self):
        from agent_framework import (
            Agent,
            BaseChatClient,
            ChatResponse,
            Content,
            FunctionInvocationLayer,
            Message,
        )

        from aagate_microsoft.sk_filter import create_aagate_function_middleware

        class StubChatClient(FunctionInvocationLayer, BaseChatClient):
            """A chat client returning a scripted function call, then a
            final text answer. The FunctionInvocationLayer mixin is
            what marks the client as able to invoke functions — without
            it the agent warns and never calls the tool."""

            def __init__(self):
                super().__init__()
                self.calls = 0

            async def _inner_get_response(self, *, messages, stream, options, **kwargs):
                self.calls += 1
                if self.calls == 1:
                    return ChatResponse(
                        messages=[
                            Message(
                                role="assistant",
                                contents=[
                                    Content.from_function_call(
                                        "call_1",
                                        "get_weather",
                                        arguments={"city": "Paris"},
                                    )
                                ],
                            )
                        ]
                    )
                return ChatResponse(
                    messages=[
                        Message(
                            role="assistant",
                            contents=[Content.from_text("Sunny in Paris.")],
                        )
                    ]
                )

        def get_weather(city: str) -> str:
            """Get the weather for a city."""
            return f"sunny in {city}"

        sink = FakeSink()
        errors = []
        middleware_fn, state = create_aagate_function_middleware(
            "http://localhost:9002",
            name="WeatherAgent",
            model="stub-model",
            sink=sink,
            on_error=errors.append,
            heartbeat_interval_seconds=3600,
        )
        agent = Agent(
            client=StubChatClient(),
            instructions="You are a weather assistant.",
            tools=[get_weather],
            middleware=[middleware_fn],
        )
        response = await agent.run("What is the weather in Paris?")
        state.finish_run()
        self.assertTrue(state.flush())

        self.assertEqual(errors, [])
        self.assertIn("Sunny in Paris", response.text)
        self.assertEqual(sink.registrations, ["WeatherAgent"])
        kinds = [e["eventType"] for e in sink.events]
        self.assertIn("tool.invocation", kinds)
        self.assertIn("tool.decision", kinds)
        invocation = next(e for e in sink.events if e["eventType"] == "tool.invocation")
        decision = next(e for e in sink.events if e["eventType"] == "tool.decision")
        self.assertEqual(invocation["payload"]["tool"], "get_weather")
        self.assertEqual(invocation["payload"]["target"], "Paris")
        self.assertEqual(
            invocation["payload"]["function_call_id"],
            decision["payload"]["function_call_id"],
        )
        self.assertTrue(decision["payload"]["success"])
        self.assertIn("sunny in Paris", decision["payload"]["result"])


@unittest.skipUnless(azure_ai_agents, "azure-ai-agents not installed")
class FoundryModelTests(unittest.TestCase):
    def test_recorded_fixtures_parse_through_real_run_step_model(self):
        from azure.ai.agents.models import RunStep, RunStepStatus, RunStepType

        for fixture in (
            "run_steps_completed.json",
            "run_steps_in_progress.json",
            "run_steps_failed.json",
        ):
            payload = load_fixture(fixture)
            steps = [RunStep(step) for step in payload["data"]]
            tool_calls = [
                call
                for step in steps
                if step.type == RunStepType.TOOL_CALLS
                for call in step.step_details.tool_calls
            ]
            self.assertTrue(tool_calls, fixture)
            for step in steps:
                self.assertIn(step.status, list(RunStepStatus))
                if step.type == RunStepType.TOOL_CALLS:
                    for call in step.step_details.tool_calls:
                        self.assertIn("id", call)
                        self.assertIn("type", call)
        completed = [RunStep(step) for step in load_fixture("run_steps_completed.json")["data"]]
        types = sorted(
            {call["type"] for step in completed if step.type == RunStepType.TOOL_CALLS for call in step.step_details.tool_calls}
        )
        self.assertEqual(
            types,
            ["bing_grounding", "code_interpreter", "file_search", "function", "mcp"],
        )


if __name__ == "__main__":
    unittest.main()
