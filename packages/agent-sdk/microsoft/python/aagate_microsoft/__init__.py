"""AAGATE adapter for Microsoft (Python).

Three disjoint surfaces, one package:

* :mod:`aagate_microsoft.sk_filter` — Semantic Kernel function
  filter and Agent Framework function middleware for code agents.
* :mod:`aagate_microsoft.foundry_run_steps` — Azure AI Agent Service
  run-steps polling adapter.
* :mod:`aagate_microsoft.copilot_poller` — Copilot Studio Application
  Insights poller (delayed telemetry, minutes to 24h lag).

All three POST to the existing AAGATE ``/api/ans`` and
``/api/telemetry`` routes. No surface here requires a cloud account
to test: every module works from recorded fixtures or fakes.
"""

from aagate_microsoft.copilot_poller import CopilotPoller, create_logs_client
from aagate_microsoft.foundry_run_steps import (
    AagateFoundryPoller,
    create_rest_fetcher,
)
from aagate_microsoft.sk_filter import (
    create_aagate_function_middleware,
    create_aagate_sk_filter,
)

__all__ = [
    "CopilotPoller",
    "AagateFoundryPoller",
    "create_aagate_function_middleware",
    "create_aagate_sk_filter",
    "create_logs_client",
    "create_rest_fetcher",
]
