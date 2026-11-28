import { AagateClient } from "../src/index.ts";

// Point this at your running AAGATE dashboard.
const client = new AagateClient({ baseUrl: process.env.AAGATE_URL ?? "http://localhost:9002" });

const { agentId, dashboardUrl } = await client.register({
  name: "Report Summarizer",
  model: "Gemini 2.0-Flash",
  version: "1.0.0",
  capabilities: ["summarize"],
});

console.log(`Agent id: ${agentId}`);
console.log(`Dashboard: ${dashboardUrl}`);

const stopHeartbeat = client.startHeartbeat();

await client.reportToolCall({
  tool: "summarize",
  target: "https://example.com/report",
  result: "ok",
});

await client.reportEvent({
  type: "anomaly",
  severity: "Low",
  message: "First run completed without errors.",
});

console.log("Heartbeat running every 60s. Press Ctrl+C to stop.");
process.on("SIGINT", () => {
  stopHeartbeat();
  process.exit(0);
});
