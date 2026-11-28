/**
 * AAGATE Microsoft adapter (TypeScript).
 *
 * Two of the three Microsoft surfaces have a real TypeScript surface:
 * the Foundry run-steps poller and the Copilot Studio Application
 * Insights poller, both over plain `fetch` against documented REST
 * endpoints. The third surface — Semantic Kernel filters / Agent
 * Framework middleware — has NO official TypeScript SDK (Semantic
 * Kernel ships .NET, Python and Java; the npm `semantic-kernel`
 * package is an unofficial community port; Agent Framework is .NET
 * and Python only), so it is Python-only in this adapter. Do not
 * invent a JS filter surface.
 */

export {
  AZURE_AI_AGENTS_VERSION,
  FoundryPoller,
  TERMINAL_RUN_STATUSES,
  TERMINAL_STEP_STATUSES,
  createRestFetcher,
  describeStepToolCall,
  parseRunStepsResponse,
  type FoundryPollerConfig,
  type RestFetcherConfig,
  type RunStep,
  type RunStepToolCall,
  type StepToolCallDescription,
  type TelemetrySink,
} from "./foundry.ts";
export {
  AZURE_MONITOR_QUERY_VERSION,
  CopilotPoller,
  DOCUMENTED_LAG,
  createLogAnalyticsQueryFn,
  defaultKql,
  parseLogsResponse,
  rowToToolCall,
  type CopilotPollerConfig,
  type CopilotToolCall,
  type CreateLogAnalyticsQueryFnConfig,
  type LogAnalyticsQueryFn,
} from "./copilot.ts";
export {
  buildToolDecisionEvent,
  buildToolInvocationEvent,
  describeToolTarget,
  summarizeResult,
  type TelemetryEventInput,
  type ToolDecisionInput,
} from "./common.ts";
