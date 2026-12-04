import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end test of a HOSTED deployment on the public testnets (default: the live demo). It spends real
 * testnet funds from wallets you fund yourself; keystores are decrypted in Node and keys never reach the
 * page. Run: pnpm test:live-web. Use PW_CHANNEL=msedge or chrome to drive an installed browser.
 */
export default defineConfig({
  testDir: "./e2e-live",
  timeout: 30 * 60_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.LIVE_BASE_URL ?? "https://tallyback-chi.vercel.app",
    trace: "off",
    ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
  },
  projects: [
    {
      name: "live",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
  ],
});
