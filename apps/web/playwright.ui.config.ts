import { defineConfig } from "@playwright/test";

const useBuild = process.env.UI_USE_BUILD === "1";

/** UI regression checks with explicit API fixtures; no database or chain transactions. */
export default defineConfig({
  testDir: "./e2e-ui",
  timeout: 60_000,
  workers: 1,
  use: {
    baseURL: "http://localhost:3197",
    viewport: { width: 1440, height: 900 },
    launchOptions: process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {},
  },
  webServer: {
    command: `node node_modules/next/dist/bin/next ${useBuild ? "start" : "dev"} -p 3197`,
    url: "http://localhost:3197/connect",
    timeout: 360_000,
    reuseExistingServer: false,
    env: { NEXT_DIST_DIR: useBuild ? ".next" : ".dev-ui" },
  },
});
