import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 90_000,
    // Integration tests start local chains and a database; run files one at a time.
    fileParallelism: false,
  },
});
