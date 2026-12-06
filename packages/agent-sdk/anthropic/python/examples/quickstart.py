"""Live quickstart: run one Claude Code session with AAGATE hooks attached.
Needs a Claude Code subscription or ANTHROPIC_API_KEY, and a running
AAGATE dashboard. ``claude-agent-sdk`` is an optional dependency:
install it first (``pip install claude-agent-sdk``).

Run from packages/agent-sdk/anthropic/python:

    AAGATE_URL=http://localhost:9002 python3 examples/quickstart.py
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "..", "python"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from aagate_anthropic.aagate_hooks import run_claude_with_aagate  # noqa: E402


async def main():
    base_url = os.environ.get("AAGATE_URL", "http://localhost:9002")
    async for message in run_claude_with_aagate(
        "List the files in the current directory and summarize what this project is.",
        base_url,
        name="Claude Code",
        # The Python SDK merges `env` over the parent environment, so only
        # extras go here (unlike the TypeScript SDK, where env replaces it).
        env={"CLAUDE_AGENT_SDK_CLIENT_APP": "aagate-anthropic-adapter/0.1.0"},
    ):
        print(f"[{type(message).__name__}]")

    print("Done. Check the AAGATE dashboard for the session's telemetry.")


if __name__ == "__main__":
    asyncio.run(main())
