"""Quickstart: report a Semantic Kernel agent run to AAGATE.

Needs a real model service (Azure OpenAI here) and a running AAGATE
dashboard. Install the SDK first:

    pip install semantic-kernel==1.47.0

Run from packages/agent-sdk/microsoft/python:

    AZURE_OPENAI_ENDPOINT=... AZURE_OPENAI_API_KEY=... \\
        python3 examples/quickstart.py
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from semantic_kernel import Kernel  # noqa: E402
from semantic_kernel.connectors.ai.open_ai import AzureChatCompletion  # noqa: E402
from semantic_kernel.filters import FilterTypes  # noqa: E402
from semantic_kernel.functions import KernelArguments, kernel_function  # noqa: E402

from aagate_microsoft.sk_filter import create_aagate_sk_filter  # noqa: E402


class WeatherPlugin:
    @kernel_function(name="get_weather")
    def get_weather(self, city: str) -> str:
        """Get the weather for a city."""
        return f"sunny in {city}"


async def main():
    filter_fn, state = create_aagate_sk_filter(
        "http://localhost:9002",
        name="WeatherAgent",
        model="gpt-4o-mini",
    )
    kernel = Kernel()
    kernel.add_service(
        AzureChatCompletion(
            service_id="azure",
            endpoint=os.environ["AZURE_OPENAI_ENDPOINT"],
            api_key=os.environ["AZURE_OPENAI_API_KEY"],
            deployment_name=os.environ.get("AZURE_OPENAI_DEPLOYMENT", "gpt-4o-mini"),
        )
    )
    kernel.add_plugin(WeatherPlugin(), plugin_name="tools")
    kernel.add_filter(FilterTypes.FUNCTION_INVOCATION, filter_fn)
    try:
        result = await kernel.invoke(
            plugin_name="tools",
            function_name="get_weather",
            arguments=KernelArguments(city="Paris"),
        )
        print(result)
    finally:
        state.finish_run()
        state.flush()


if __name__ == "__main__":
    asyncio.run(main())
