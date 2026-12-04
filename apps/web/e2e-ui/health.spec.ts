import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const address = "0x3855457ec6E422aEFfc0F807D967428FF9Be1065";

test.beforeEach(async ({ page }) => {
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown;
    if (path.endsWith("/me")) {
      data = {
        user: { id: "user", wallet: address },
        workspaces: [{ id: "workspace", name: "My workspace", slug: "workspace", defaults: {} }],
      };
    } else if (path.endsWith("/public/health")) {
      data = {
        overall: "healthy",
        chains: [
          { chainId: 5318007, name: "Reactive Lasna" },
          { chainId: 84532, name: "Base Sepolia" },
          { chainId: 1301, name: "Unichain Sepolia" },
        ].map((c) => ({
          ...c,
          status: "healthy",
          reasons: [],
          sampledAt: new Date().toISOString(),
          headBlock: "67340228",
          headAgeSeconds: 1,
          rpcLatencyMs: 21,
          contract: address,
          nativeBalanceWei: "1000000000000000000",
          reservesWei: "0",
          debtWei: "0",
          estimatedOperations: 50,
          details:
            c.chainId === 5318007
              ? {
                  subscriptions: "confirmed",
                  cronEnabled: false,
                  lastCronAt: 0,
                  retryQueue: "2",
                  expiryQueue: "1",
                }
              : null,
        })),
        indexer: { lagSeconds: 0, streams: 3 },
        openIncidents: 0,
        asOf: new Date().toISOString(),
      };
    } else if (path.endsWith("/public/deployment")) {
      data = {
        contracts: [
          { role: "InvoiceCoordinator", chainId: 5318007, address },
          { role: "InvoiceEscrow", chainId: 84532, address },
          { role: "InvoiceEscrow", chainId: 1301, address },
        ],
      };
    } else {
      throw new Error(`Unexpected API request: ${path}`);
    }
    await route.fulfill({ json: { data, meta: { requestId: "ui-fixture" } } });
  });
});

for (const width of [360, 768, 1024, 1440]) {
  test(`health layout and accessibility at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/app/health");
    await expect(page.getByRole("heading", { name: "Reactive health", exact: true })).toBeVisible();
    await expect(page.getByText("Overall: Healthy")).toBeVisible();
    await expect(page.getByText("Confirmed", { exact: true })).toBeVisible();
    await expect(page.getByText("Off. Retries and closes require processDue")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      result.violations.filter((v) => ["serious", "critical"].includes(v.impact ?? "")),
    ).toEqual([]);
    if (width < 1024) {
      await page.getByRole("button", { name: "Menu", exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Workspace" })).toBeVisible();
      await page.getByRole("button", { name: "Close menu" }).click();
    } else {
      const nav = page.getByRole("navigation", { name: "Workspace" });
      const before = await nav.boundingBox();
      await page.locator("#main").evaluate((el) => {
        const spacer = document.createElement("div");
        spacer.style.height = "1600px";
        el.append(spacer);
        el.scrollTop = 500;
      });
      expect(await page.locator("#main").evaluate((el) => el.scrollTop)).toBe(500);
      expect((await nav.boundingBox())?.y).toBe(before?.y);
      await expect(nav.getByRole("link", { name: "Developers", exact: true })).toBeInViewport();
      await page.locator("#main").evaluate((el) => {
        el.lastElementChild?.remove();
        el.scrollTop = 0;
      });
    }
    await page.screenshot({ path: `test-results/health-${width}.png`, fullPage: true });
  });
}

test("invalid funding never opens a wallet request", async ({ page }) => {
  await page.goto("/app/health");
  const card = page.getByRole("article").first();
  for (const amount of ["0", "-1", "invalid"]) {
    await card.getByRole("textbox").fill(amount);
    await card.getByRole("button", { name: "Fund contract" }).click();
    await expect(card.getByRole("alert")).toContainText("Enter an amount");
  }
});

test("health request failure shows a recoverable error", async ({ page }) => {
  await page.route("**/api/v1/public/health", (route) => route.fulfill({ status: 503, json: {} }));
  await page.goto("/app/health");
  await expect(
    page.getByRole("alert").getByText("Live status is delayed.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByText("Overall: Healthy")).toHaveCount(0);
});
