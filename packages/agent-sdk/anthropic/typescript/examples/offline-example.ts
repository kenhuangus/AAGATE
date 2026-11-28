/**
 * Offline example: drive the AAGATE Anthropic hooks with fake hook inputs.
 * No Claude Code CLI, no API key, no AAGATE server — the sink just prints
 * the telemetry events the hooks would have POSTed.
 *
 * Run: npm run example:offline  (from packages/agent-sdk/anthropic)
 */
import { AagateHookState, type TelemetryEventInput } from "../src/hooks.ts";

const printed: TelemetryEventInput[] = [];

const state = new AagateHookState({
  baseUrl: "http://localhost:9002",
  name: "Offline Demo Agent",
  sink: {
    async register() {
      console.log("register() called");
      return {
        agentId: "offline-demo-1",
        dashboardUrl: "http://localhost:9002/agent/offline-demo-1",
        did: "did:aagate:offline-demo-1",
        spiffeId: "spiffe://aagate/offline-demo-1",
      };
    },
    async sendTelemetryEvent(event) {
      printed.push(event);
      console.log(JSON.stringify(event));
    },
  },
});

const base = {
  session_id: "session-offline",
  transcript_path: "/tmp/transcript.jsonl",
  cwd: "/tmp/work",
} as const;

state.onSessionStart({ ...base, hook_event_name: "SessionStart", source: "startup" });
await state.flush();

state.onPreToolUse({
  ...base,
  hook_event_name: "PreToolUse",
  tool_name: "Read",
  tool_input: { file_path: "/tmp/work/notes.md" },
  tool_use_id: "toolu_offline_1",
});
state.onPostToolUse({
  ...base,
  hook_event_name: "PostToolUse",
  tool_name: "Read",
  tool_input: { file_path: "/tmp/work/notes.md" },
  tool_response: "notes",
  tool_use_id: "toolu_offline_1",
  duration_ms: 3,
});

// A failed Bash call: PostToolUse never fires for failures, so the
// PostToolUseFailure hook is what records the decision.
state.onPreToolUse({
  ...base,
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command: "exit 1" },
  tool_use_id: "toolu_offline_2",
});
state.onPostToolUseFailure({
  ...base,
  hook_event_name: "PostToolUseFailure",
  tool_name: "Bash",
  tool_input: { command: "exit 1" },
  tool_use_id: "toolu_offline_2",
  error: "Bash exited with code 1",
  duration_ms: 5,
});

// An MCP tool is reported verbatim as its tool name.
state.onPreToolUse({
  ...base,
  hook_event_name: "PreToolUse",
  tool_name: "mcp__github__search_repositories",
  tool_input: { query: "aagate" },
  tool_use_id: "toolu_offline_3",
});
state.onPostToolUse({
  ...base,
  hook_event_name: "PostToolUse",
  tool_name: "mcp__github__search_repositories",
  tool_input: { query: "aagate" },
  tool_response: "[]",
  tool_use_id: "toolu_offline_3",
  duration_ms: 11,
});

state.onSessionEnd({ ...base, hook_event_name: "SessionEnd", reason: "logout" });
await state.flush();

console.log(`\n${printed.length} telemetry events (printed, not sent).`);
