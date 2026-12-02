import {
  expect,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { devAccounts } from "@tallyback/devnet";
import { installWallet, type TestWallet } from "./wallet";

export const accounts = devAccounts();
export type Who = "merchant" | "merchant2" | "payerA" | "payerB" | "payerC";

export interface Actor {
  ctx: BrowserContext;
  page: Page;
  wallet: TestWallet;
  address: `0x${string}`;
}

export async function actor(
  browser: Browser,
  who: Who,
  viewport = { width: 1440, height: 900 },
): Promise<Actor> {
  const ctx = await browser.newContext({ viewport, baseURL: "http://localhost:3000" });
  const page = await ctx.newPage();
  page.on("response", (r) => {
    // 401 (anonymous /me) and 404 (a deposit not indexed yet) are expected states, not faults.
    if (
      r.status() >= 400 &&
      r.status() !== 401 &&
      !(r.status() === 404 && r.url().includes("/deposits/"))
    )
      console.log(`[${who}] HTTP ${r.status()} ${r.url()}`);
  });
  page.on("pageerror", (e) => console.log(`[${who}] page error: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/status of (401|404)/.test(m.text()))
      console.log(`[${who}] console error: ${m.text().slice(0, 300)}`);
  });
  const wallet = await installWallet(page, accounts[who]);
  return { ctx, page, wallet, address: accounts[who].address };
}

/** Connects the injected wallet on /connect and signs in with it (SIWE). */
export async function signIn(page: Page): Promise<void> {
  await page.goto("/connect");
  await page.getByRole("button", { name: "Browser wallet" }).click();
  await expect(page.getByText(/Connected as/)).toBeVisible();
  await page.getByRole("button", { name: "Sign in with wallet" }).click();
  // A successful sign-in continues straight into the workspace.
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

export interface NewInvoice {
  reference: string;
  title?: string;
  amount: string;
  chains?: ("Base Sepolia" | "Unichain Sepolia")[];
}

/** Fills the form, signs the registration and waits until the payment link is ready. Returns the link path. */
export async function createInvoice(page: Page, inv: NewInvoice): Promise<string> {
  const t0 = Date.now();
  await page.goto("/app/invoices/new");
  await page.getByLabel("Reference").fill(inv.reference);
  await page.getByLabel("Title").fill(inv.title ?? "Website design");
  await page.getByLabel("Amount due (USDC)").fill(inv.amount);
  if (inv.chains) {
    for (const c of ["Base Sepolia", "Unichain Sepolia"] as const) {
      const box = page.getByRole("checkbox", { name: c });
      if ((await box.isChecked()) !== inv.chains.includes(c))
        await box.setChecked(inv.chains.includes(c));
    }
  }
  await page.getByRole("button", { name: "Review terms" }).click();
  await expect(
    page.getByText("These payment terms cannot be edited after registration."),
  ).toBeVisible();
  const sw = page.getByRole("button", { name: "Switch network" });
  const register = page.getByRole("button", { name: "Sign and register invoice" });
  // The wallet may need to move to Reactive Lasna first; wait for whichever control is offered.
  await expect(sw.or(register)).toBeVisible();
  if (await sw.isVisible()) await sw.click();
  await register.click();
  await expect(page).toHaveURL(/\/app\/invoices\/[0-9a-f-]{36}/, { timeout: 60_000 });
  await expect(page.getByText("Invoice ready. Share this link to accept USDC.")).toBeVisible({
    timeout: 90_000,
  });
  console.log(`invoice ${inv.reference} ready after ${Date.now() - t0} ms`);
  const link = await page.locator("span.mono", { hasText: "/pay/" }).first().innerText();
  return new URL(link).pathname;
}

/** Chooses a network and completes the approval step if one is needed, leaving the deposit button ready. */
export async function prepareDeposit(
  page: Page,
  network: "Base Sepolia" | "Unichain Sepolia",
  amountLabel = /Deposit \d+(\.\d+)? USDC/,
): Promise<Locator> {
  await page.getByRole("radio", { name: new RegExp(network) }).check();
  const sw = page.getByRole("button", { name: "Switch network" });
  const approve = page.getByRole("button", { name: /^Approve \d+(\.\d+)? USDC$/ });
  const deposit = page.getByRole("button", { name: amountLabel });
  await expect(sw.or(approve).or(deposit)).toBeVisible({ timeout: 30_000 });
  if (await sw.isVisible()) await sw.click();
  await expect(approve.or(deposit)).toBeEnabled({ timeout: 30_000 });
  if (await approve.isVisible()) {
    await approve.click();
    await expect(page.getByText("Approval confirmed. Now sign the deposit.")).toBeVisible({
      timeout: 60_000,
    });
    await expect(deposit).toBeEnabled({ timeout: 30_000 });
  }
  return deposit;
}

/** Prepares and presses the final deposit button. */
export async function pay(
  page: Page,
  network: "Base Sepolia" | "Unichain Sepolia",
  amountLabel?: RegExp,
): Promise<void> {
  await (await prepareDeposit(page, network, amountLabel)).click();
}
