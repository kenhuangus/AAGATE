/**
 * AAGATE AWS adapter (TypeScript).
 *
 * Report an Amazon Bedrock agent run and a Strands agent run to
 * AAGATE as telemetry. `@aws-sdk/client-bedrock-agent-runtime` and
 * `@strands-agents/sdk` are optional peer dependencies: importing
 * this package never loads either.
 */

export {
  BOTO3_VERSION,
  AagateBedrockTracer,
  describeInvocation,
  describeObservation,
  runBedrockWithAagate,
  type AagateBedrockTracerConfig,
  type RunBedrockWithAagateOptions,
  type TelemetrySink as BedrockTelemetrySink,
  type ToolCallRecord as BedrockToolCallRecord,
} from "./bedrock.ts";

export {
  STRANDS_VERSION,
  AagateStrandsState,
  aagateHooks,
  describeToolResult,
  type AagateHooksConfig,
  type AagateStrandsStateConfig,
  type TelemetrySink as StrandsTelemetrySink,
  type ToolCallRecord as StrandsToolCallRecord,
} from "./strands.ts";

export {
  buildToolDecisionEvent,
  describeToolTarget,
  summarizeText,
  truncate,
  type ToolDecisionInput,
} from "./common.ts";
