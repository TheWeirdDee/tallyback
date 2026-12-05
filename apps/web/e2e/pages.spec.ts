import { mkdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { actor, createInvoice, pay, signIn, type Actor } from "./support/app";

const VIEWPORTS = [
  { name: "360", width: 360, height: 740 },
  { name: "768", width: 768, height: 1024 },
  { name: "1440", width: 1440, height: 900 },
] as const;
const SHOTS = process.env.SHOTS_DIR;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

test.describe.configure({ mode: "default" });

let merchant: Actor;
let payLink = "";
let receiptPath = "";

test.beforeAll(async ({ browser }) => {
  // A real invoice and payment, so checkout and receipt pages are checked with real data.
  merchant = await actor(browser, "merchant2");
  await signIn(merchant.page);
  payLink = await createInvoice(merchant.page, { reference: "E2E-PAGES-1", amount: "2.00" });
  const payer = await actor(browser, "payerB");
  await payer.page.goto(payLink);
  await payer.page.getByRole("button", { name: "Browser wallet" }).click();
  await pay(payer.page, "Base Sepolia");
  await payer.page.getByRole("link", { name: "Download receipt" }).waitFor({ timeout: 90_000 });
  receiptPath = new URL(
    (await payer.page
      .getByRole("link", { name: "Download receipt" })
      .getAttribute("href", { timeout: 5000 })) as string,
    "http://localhost:3000",
  ).pathname;
  await payer.ctx.close();
});
test.afterAll(async () => merchant?.ctx.close());

async function noHorizontalScroll(page: Page) {
  const over = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(over, "page scrolls sideways").toBeLessThanOrEqual(0);
}

async function accessible(page: Page) {
  // Measure the settled page: entrance animations would otherwise be caught mid-fade.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const bad = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(
    bad.map(
      (v) =>
        `${v.id}: ${v.nodes
          .slice(0, 3)
          .map((n) => n.target.join(" "))
          .join(" | ")}`,
    ),
  ).toEqual([]);
}

const PUBLIC = [
  "/",
  "/connect",
  "/docs",
  "/guide",
  "/proof",
  "/privacy",
  "/terms",
  "/does-not-exist",
];

for (const vp of VIEWPORTS) {
  test.describe(`viewport ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    for (const path of PUBLIC) {
      test(`public ${path}`, async ({ page }) => {
        const res = await page.goto(path);
        expect(res?.status()).toBe(path === "/does-not-exist" ? 404 : 200);
        await expect(page.locator("h1").first()).toBeVisible();
        await noHorizontalScroll(page);
        await accessible(page);
        if (SHOTS)
          await page.screenshot({
            path: join(
              SHOTS,
              `${vp.name}-${path === "/" ? "home" : path.slice(1).replace(/\//g, "_")}.png`,
            ),
            fullPage: true,
          });
      });
    }

    test("checkout and receipt", async ({ page }) => {
      await page.goto(payLink);
      await expect(page.getByRole("heading", { name: "Pay invoice E2E-PAGES-1" })).toBeVisible();
      await noHorizontalScroll(page);
      await accessible(page);
      if (SHOTS)
        await page.screenshot({ path: join(SHOTS, `${vp.name}-checkout.png`), fullPage: true });
      await page.goto(receiptPath);
      await expect(
        page.getByRole("heading", { name: /Receipt for invoice E2E-PAGES-1/ }),
      ).toBeVisible();
      await noHorizontalScroll(page);
      await accessible(page);
      if (SHOTS)
        await page.screenshot({ path: join(SHOTS, `${vp.name}-receipt.png`), fullPage: true });
    });

    const APP_PAGES = [
      "/app",
      "/app/invoices",
      "/app/invoices/new",
      "/app/payments",
      "/app/refunds",
      "/app/analytics",
      "/app/health",
      "/app/settings",
      "/app/settings/developers",
    ];
    for (const path of APP_PAGES) {
      test(`workspace ${path}`, async () => {
        const p = merchant.page;
        await p.setViewportSize({ width: vp.width, height: vp.height });
        await p.goto(path);
        await expect(p.locator("h1").first()).toBeVisible();
        // Loading skeletons are gone, so the page is checked in its settled state.
        await expect(p.locator(".animate-pulse")).toHaveCount(0);
        await noHorizontalScroll(p);
        await accessible(p);
        if (SHOTS)
          await p.screenshot({
            path: join(
              SHOTS,
              `${vp.name}-app-${path.slice(5).replace(/\//g, "_") || "overview"}.png`,
            ),
            fullPage: true,
          });
      });
    }
  });
}

test("desktop navigation stays in place while workspace content scrolls", async () => {
  const p = merchant.page;
  await p.setViewportSize({ width: 1440, height: 700 });
  await p.goto("/app/health");
  await expect(p.locator(".animate-pulse")).toHaveCount(0);
  const nav = p.getByRole("navigation", { name: "Workspace" });
  const before = await nav.boundingBox();
  const main = p.locator("#main");
  await main.evaluate((el) => {
    const spacer = document.createElement("div");
    spacer.style.height = "1500px";
    spacer.dataset.scrollTest = "true";
    el.appendChild(spacer);
    el.scrollTop = 500;
  });
  expect(await main.evaluate((el) => el.scrollTop)).toBe(500);
  expect((await nav.boundingBox())?.y).toBe(before?.y);
  await expect(nav.getByRole("link", { name: "Developers", exact: true })).toBeInViewport();
  await main.evaluate((el) => {
    el.querySelector('[data-scroll-test="true"]')?.remove();
    el.scrollTop = 0;
  });
});

test("every internal link on the public pages resolves, and external links are safe", async ({
  page,
  request,
}) => {
  const seen = new Set<string>();
  for (const path of [
    "/",
    "/docs",
    "/guide",
    "/proof",
    "/privacy",
    "/terms",
    "/connect",
    payLink,
  ]) {
    await page.goto(path);
    const links = await page.$$eval("a[href]", (as) =>
      as.map((a) => ({
        href: (a as HTMLAnchorElement).getAttribute("href")!,
        target: a.getAttribute("target"),
        rel: a.getAttribute("rel"),
      })),
    );
    for (const l of links) {
      if (/^https?:\/\//.test(l.href) && !l.href.startsWith("http://localhost")) {
        expect(l.target, l.href).toBe("_blank");
        expect(l.rel, l.href).toMatch(/noopener/);
        continue;
      }
      if (l.href.startsWith("#") || l.href.startsWith("mailto:") || seen.has(l.href)) continue;
      seen.add(l.href);
      const url = new URL(l.href, "http://localhost:3000");
      const res = await request.get(url.pathname);
      expect(res.status(), `${path} -> ${l.href}`).toBeLessThan(400);
    }
  }
  expect(seen.size).toBeGreaterThan(10);
});

test("keyboard: skip link, visible focus and dialog containment", async ({ page }) => {
  await page.goto("/docs");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();

  // Every focusable element on the landing page shows a visible focus indicator.
  await page.goto("/");
  const stops = new Set<string>();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      const cs = getComputedStyle(el);
      const visible =
        (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== "none";
      return { id: `${el.tagName}:${el.textContent?.trim().slice(0, 30)}`, visible };
    });
    if (info) {
      expect(info.visible, `no focus indicator on ${info.id}`).toBe(true);
      stops.add(info.id);
    }
  }
  expect(stops.size).toBeGreaterThan(8);

  // Cancel dialog: focus moves into it, Escape closes it, focus returns to the trigger.
  const p = merchant.page;
  await p.setViewportSize({ width: 1440, height: 900 });
  await createInvoice(p, { reference: "E2E-DIALOG-1", amount: "3.00" });
  const trigger = p.getByRole("button", { name: "Cancel invoice" });
  await trigger.focus();
  await p.keyboard.press("Enter");
  const dialog = p.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("proof pages show stored runs with their real receipts and label harness runs honestly", async ({
  page,
  request,
}) => {
  const list = (await (await request.get("http://127.0.0.1:4000/api/v1/public/proof")).json()) as {
    data: { runId: string; scenario: string; conditions: { kind?: string } }[];
  };
  test.skip(
    list.data.length === 0,
    "No stored runs. Run `pnpm smoke:local` before starting the stack to exercise this page.",
  );
  await page.goto("/proof");
  await expect(page.getByRole("heading", { name: "Recorded runs" })).toBeVisible();
  await expect(page.getByText("Isolated test, not live").first()).toBeVisible();
  await accessible(page);
  const run = list.data.find((r) => r.scenario === "competing-deposits") ?? list.data[0]!;
  await page.goto(`/proof/${run.runId}`);
  await expect(page.getByRole("heading", { name: run.scenario })).toBeVisible();
  await expect(
    page.getByText(
      "This run used a local test harness. It is not evidence about the public networks.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("table", { name: /Transaction trace/ })).toBeVisible();
  expect(
    await page
      .getByRole("table", { name: /Transaction trace/ })
      .getByRole("row")
      .count(),
  ).toBeGreaterThan(4);
  await noHorizontalScroll(page);
  await accessible(page);
  // An unknown run is a 404 that reveals nothing.
  const missing = await page.goto("/proof/not-a-run");
  expect(missing?.status()).toBe(404);
});
