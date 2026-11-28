/**
 * AAGATE GCP adapter (TypeScript).
 *
 * Report a Google ADK agent run to AAGATE as telemetry via ADK
 * before_tool/after_tool callbacks. `@google/adk` is an optional peer
 * dependency: importing this package never loads it.
 */

export {
  ADK_VERSION,
  AagateCallbackState,
  aagateCallbacks,
  buildToolDecisionEvent,
  describeToolTarget,
  responseError,
  runAdkWithAagate,
  summarizeResult,
  type AagateCallbacksConfig,
  type RunAdkWithAagateOptions,
  type TelemetryEventInput,
  type TelemetrySink,
  type ToolCallRecord,
  type ToolDecisionInput,
} from "./callbacks.ts";
