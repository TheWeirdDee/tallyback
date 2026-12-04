import { defineConfig } from "vitest/config";

// Each file deploys three real local chains. Serialize files and allow RPC/deployment time.
export default defineConfig({
  test: { fileParallelism: false, testTimeout: 120_000, hookTimeout: 120_000 },
});
