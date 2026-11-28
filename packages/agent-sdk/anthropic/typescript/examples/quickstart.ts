/**
 * Live quickstart: run one Claude Code session with AAGATE hooks attached.
 * Needs a Claude Code subscription or ANTHROPIC_API_KEY, and a running
 * AAGATE dashboard. The Claude Agent SDK is an optional peer dependency:
 * install it first (`npm install @anthropic-ai/claude-agent-sdk`).
 *
 * Run: AAGATE_URL=http://localhost:9002 npm run example
 *   (from packages/agent-sdk/anthropic)
 */
import { runClaudeWithAagate } from "../src/index.ts";

const baseUrl = process.env.AAGATE_URL ?? "http://localhost:9002";

for await (const message of runClaudeWithAagate(
  "List the files in the current directory and summarize what this project is.",
  {
    baseUrl,
    name: "Claude Code",
    // `env` is merged over process.env — the CLI keeps its PATH, HOME,
    // and ANTHROPIC_API_KEY. Never pass env without ...process.env.
    env: { CLAUDE_AGENT_SDK_CLIENT_APP: "aagate-anthropic-adapter/0.1.0" },
  },
)) {
  if (message && typeof message === "object" && "type" in message) {
    console.log(`[${(message as { type: string }).type}]`);
  }
}

console.log("Done. Check the AAGATE dashboard for the session's telemetry.");
