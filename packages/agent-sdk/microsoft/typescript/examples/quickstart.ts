/**
 * Quickstart: poll a Foundry agent run into AAGATE.
 *
 * Needs a Foundry project, a thread/run that already exists (create
 * one in the Foundry portal or with the Azure SDK), and a running
 * AAGATE dashboard. Install the optional peer dependency first:
 *
 *   npm install @azure/identity
 *
 * NOTE (UNVERIFIED): the Entra token scope `https://ai.azure.com/.default`
 * has not been confirmed against a live project — if the service
 * rejects the token, the scope is the first thing to check.
 *
 * Run from packages/agent-sdk/microsoft:
 *
 *   FOUNDRY_PROJECT_ENDPOINT=https://<ai-services>.services.ai.azure.com/api/projects/<project> \
 *   FOUNDRY_THREAD_ID=thread_... FOUNDRY_RUN_ID=run_... \
 *   npm run example
 */

import { DefaultAzureCredential } from "@azure/identity";
import { FoundryPoller, createRestFetcher } from "../src/foundry.ts";

async function main(): Promise<void> {
  const endpoint = process.env.FOUNDRY_PROJECT_ENDPOINT;
  const threadId = process.env.FOUNDRY_THREAD_ID;
  const runId = process.env.FOUNDRY_RUN_ID;
  if (!endpoint || !threadId || !runId) {
    throw new Error("Set FOUNDRY_PROJECT_ENDPOINT, FOUNDRY_THREAD_ID and FOUNDRY_RUN_ID.");
  }
  const credential = new DefaultAzureCredential();
  const fetcher = createRestFetcher({
    endpoint,
    getToken: async () => (await credential.getToken("https://ai.azure.com/.default")).token,
  });
  const poller = new FoundryPoller({
    baseUrl: process.env.AAGATE_BASE_URL ?? "http://localhost:9002",
    stepsFetcher: fetcher.listSteps,
    runFetcher: fetcher.getRun,
  });
  const status = await poller.pollUntilTerminal(threadId, runId);
  console.log(`Run finished with status: ${status}`);
}

await main();
