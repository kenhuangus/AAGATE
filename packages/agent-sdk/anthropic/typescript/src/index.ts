/**
 * Public entry point for the AAGATE Anthropic adapter (TypeScript).
 *
 * The Claude Agent SDK is an optional peer dependency: importing this
 * module never loads it. `runClaudeWithAagate` lazy-imports it.
 */
export {
  AagateHookState,
  aagateHooks,
  buildToolDecisionEvent,
  describeToolTarget,
  mergeCliEnv,
  runClaudeWithAagate,
  type AagateHooksConfig,
  type RunClaudeWithAagateOptions,
  type TelemetrySink,
  type ToolCallRecord,
  type ToolDecisionInput,
} from "./hooks.ts";
