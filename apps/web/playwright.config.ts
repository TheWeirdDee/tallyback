import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

const WEB = "http://localhost:3000";
const rpc = {
  base: "http://127.0.0.1:8545",
  unichain: "http://127.0.0.1:8546",
  lasna: "http://127.0.0.1:8547",
};
const chromium =
  process.env.PW_CHROMIUM ??
  (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);

/**
 * End-to-end tests run against an isolated local stack: three Anvil chains with test doubles, the real
 * contracts, Postgres, the API, the worker and the production web build. Wallets are injected test
 * wallets that sign in Node. None of this is evidence about the public networks.
 */
export default defineConfig({
  testDir: "./e2e",
  timeout: 240_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: WEB,
    trace: "off",
    launchOptions: chromium
      ? { executablePath: chromium, args: ["--no-sandbox"] }
      : { args: ["--no-sandbox"] },
  },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: [
    {
      command: "pnpm --dir ../.. exec tsx scripts/dev-stack.ts",
      url: "http://127.0.0.1:4000/healthz",
      timeout: 120_000,
      reuseExistingServer: !process.env.CI,
      env: {
        DEV_DATABASE_NAME: "tallyback_e2e",
        DEV_STATE_DIR: ".dev-e2e",
        LOG_LEVEL: "warn",
        DEV_TRANSPORT_POLL_MS: "2000",
      },
    },
    {
      command: "pnpm exec next build && pnpm exec next start -p 3000",
      url: WEB,
      timeout: 360_000,
      reuseExistingServer: !process.env.CI,
      env: {
        API_ORIGIN: "http://127.0.0.1:4000",
        NEXT_PUBLIC_BASE_RPC_URL: rpc.base,
        NEXT_PUBLIC_UNICHAIN_RPC_URL: rpc.unichain,
        NEXT_PUBLIC_LASNA_RPC_URL: rpc.lasna,
        NEXT_PUBLIC_SITE_URL: WEB,
      },
    },
  ],
});
