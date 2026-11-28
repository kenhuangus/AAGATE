/**
 * OpenAI Agents SDK adapter for AAGATE (TypeScript).
 *
 * One processor, wired into the platform SDK's global trace provider:
 * it registers the agent, reports tool calls / decisions / handoffs /
 * hosted-tool calls as AAGATE telemetry, and synthesizes a heartbeat
 * while a run is active. See `processor.ts` and `mapping.ts`.
 */

export {
  buildToolDecisionEvent,
  eventsForSpanEnd,
  eventsForSpanStart,
  heartbeatEvent,
  HOSTED_TOOL_CALL_TYPES,
  responseOutputItems,
  truncate,
  type SpanDataLike,
  type SpanErrorLike,
} from "./mapping.ts";
export {
  AagateTracingProcessor,
  createClientSink,
  createSink,
  installAagateTracing,
  installAagateTracingForClient,
  type OpenAiAdapterOptions,
  type TelemetrySink,
} from "./processor.ts";
