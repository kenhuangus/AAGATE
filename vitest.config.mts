import path from "path";
import { fileURLToPath } from "url";
import { defineConfig } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "./src"),
    },
  },
  test: {
    environment: "node",
    include: [
      "src/**/*.test.ts",
      "packages/agent-sdk/anthropic/typescript/src/**/*.test.ts",
      "packages/agent-sdk/aws/typescript/src/**/*.test.ts",
      "packages/agent-sdk/gcp/typescript/src/**/*.test.ts",
      "packages/agent-sdk/microsoft/typescript/src/**/*.test.ts",
      "packages/agent-sdk/openai/typescript/src/**/*.test.ts",
    ],
  },
});
