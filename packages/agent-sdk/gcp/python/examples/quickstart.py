"""Live quickstart: run one ADK agent turn with AAGATE callbacks
attached. Needs a Gemini API key or Vertex AI credentials, and a
running AAGATE dashboard. ``google-adk`` is an optional dependency:
install it first (``pip install -e ".[adk]"`` from this directory —
version pinned to 2.15.1).

Run from packages/agent-sdk/gcp/python:

    AAGATE_URL=http://localhost:9002 python3 examples/quickstart.py
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_gcp.aagate_callbacks import (  # noqa: E402
    create_aagate_callbacks,
    run_adk_with_aagate,
)


def get_weather(city: str) -> str:
    """Get the weather for a city."""
    return f"sunny in {city}"


async def main():
    from google.adk.agents import LlmAgent
    from google.adk.tools import FunctionTool

    base_url = os.environ.get("AAGATE_URL", "http://localhost:9002")
    callbacks, state = create_aagate_callbacks(
        base_url, name="WeatherAgent", model="gemini-2.5-flash"
    )
    agent = LlmAgent(
        name="WeatherAgent",
        model="gemini-2.5-flash",
        instruction="Answer weather questions with the get_weather tool.",
        tools=[FunctionTool(get_weather)],
        **callbacks,
    )
    async for event in run_adk_with_aagate(
        agent,
        "What is the weather in Paris?",
        base_url,
        state=state,
    ):
        print(f"[{type(event).__name__}]")

    print("Done. Check the AAGATE dashboard for the run's telemetry.")


if __name__ == "__main__":
    asyncio.run(main())
