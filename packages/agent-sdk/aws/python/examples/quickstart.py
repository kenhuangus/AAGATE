"""Quickstart: a real Bedrock agent run and a real Strands agent run
reported to AAGATE. Needs AWS credentials + a Bedrock agent for the
first half, and a model for the second (a Bedrock model by default —
swap in any Strands model, e.g. Ollama, for a fully local run).

Run from packages/agent-sdk/aws/python:

    python3 examples/quickstart.py
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

BASE_URL = "http://localhost:9002"


def bedrock_quickstart():
    import boto3

    from aagate_aws.bedrock_wrapper import run_bedrock_with_aagate

    client = boto3.client("bedrock-agent-runtime", region_name="us-east-1")
    text = b"".join(
        event["chunk"]["bytes"]
        for event in run_bedrock_with_aagate(
            client,
            agent_id=os.environ["BEDROCK_AGENT_ID"],
            agent_alias_id=os.environ.get("BEDROCK_AGENT_ALIAS_ID", "TSTALIASID"),
            session_id="aagate-session-1",
            input_text="What is the weather in Paris?",
            base_url=BASE_URL,
        )
        if "chunk" in event
    )
    print(text.decode())


def strands_quickstart():
    from strands import Agent, tool
    from strands.models.bedrock import BedrockModel

    from aagate_aws.strands_hooks import create_aagate_hooks

    @tool
    def get_weather(city: str) -> str:
        """Get the weather for a city."""
        return f"sunny in {city}"

    provider, state = create_aagate_hooks(
        BASE_URL, name="WeatherAgent", model="anthropic.claude-3-5-sonnet-20241022-v2:0"
    )
    agent = Agent(
        model=BedrockModel(
            model_id="anthropic.claude-3-5-sonnet-20241022-v2:0",
            region_name="us-east-1",
        ),
        tools=[get_weather],
        hooks=[provider],
        name="WeatherAgent",
    )
    try:
        result = agent("What is the weather in Paris?")
        print(result)
    finally:
        state.flush()


if __name__ == "__main__":
    bedrock_quickstart()
    strands_quickstart()
