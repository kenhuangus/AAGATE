"""AAGATE AWS adapter (Python).

Report an Amazon Bedrock agent run and a Strands agent run to AAGATE
as telemetry. ``boto3`` and ``strands-agents`` are optional
dependencies: importing this package never loads either.
"""

from aagate_aws._common import build_tool_decision_event, describe_tool_target
from aagate_aws.bedrock_wrapper import (
    BOTO3_VERSION,
    AagateBedrockTracer,
    describe_invocation,
    describe_observation,
    run_bedrock_with_aagate,
)
from aagate_aws.strands_hooks import (
    STRANDS_VERSION,
    AagateHookProvider,
    AagateStrandsState,
    create_aagate_hooks,
    describe_tool_result,
)

__all__ = [
    "BOTO3_VERSION",
    "STRANDS_VERSION",
    "AagateBedrockTracer",
    "AagateHookProvider",
    "AagateStrandsState",
    "build_tool_decision_event",
    "create_aagate_hooks",
    "describe_invocation",
    "describe_observation",
    "describe_tool_result",
    "describe_tool_target",
    "run_bedrock_with_aagate",
]
