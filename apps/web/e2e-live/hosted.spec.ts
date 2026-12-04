import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import type { LocalAccount } from "viem/accounts";
import { readKeystore } from "../../../scripts/lib/keystore";
import { installWallet } from "../e2e/support/wallet";

/**
 * The hosted app, end to end, on the public testnets: a merchant signs in and registers a 1 USDC invoice
 * through the web app; two payers open the public link and deposit at the same time, one on Base Sepolia
 * and one on Unichain Sepolia. Reactive must settle exactly one, refund the other on its own network, and
 * the app must show both outcomes, the merchant's invoice as Paid and a receipt for each payer.
 */

const DIR = resolve(process.env.LIVE_KEYSTORE_DIR ?? "../../.secrets/keystores");
const PASSWORD = readFileSync(
  resolve(process.env.LIVE_KEYSTORE_PASSWORD_FILE ?? "../../.secrets/keystore.pass"),
  "utf8",
).trim();
const MERCHANT = process.env.LIVE_MERCHANT ?? "merchant2";
const RPC: Record<number, string> = {
  84532: process.env.LIVE_BASE_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com",
  1301: process.env.LIVE_UNICHAIN_RPC_URL ?? "https://sepolia.unichain.org",
  5318007: process.env.LIVE_LASNA_RPC_URL ?? "https://lasna-rpc.rnk.dev/",
};
const USDC: Record<number, Address> = {
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  1301: "0x31d0220469e10c4E71834a79b1f276d740d3768F",
};

function account(name: string): LocalAccount {
  return readKeystore(resolve(DIR, name), PASSWORD) as LocalAccount;
}

async function usdc(chainId: number, who: Address): Promise<bigint> {
  const c = createPublicClient({ transport: http(RPC[chainId]) });
  return c.readContract({
    address: USDC[chainId]!,
    abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
    functionName: "balanceOf",
    args: [who],
  });
}

async function actor(browser: Browser, name: string) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log(`[${name}] page error: ${e.message}`));
  page.on("response", (r) => {
    if (r.status() >= 500) console.log(`[${name}] HTTP ${r.status()} ${r.url()}`);
  });
  const acct = account(name);
  const wallet = await installWallet(page, acct, 84532, RPC);
  return { ctx, page, wallet, address: acct.address };
}

async function prepareDeposit(page: Page, network: "Base Sepolia" | "Unichain Sepolia") {
  await page.getByRole("radio", { name: new RegExp(network) }).check();
  const sw = page.getByRole("button", { name: "Switch network" });
  const approve = page.getByRole("button", { name: /^Approve \d+(\.\d+)? USDC$/ });
  const deposit = page.getByRole("button", { name: /Deposit \d+(\.\d+)? USDC/ });
  await expect(sw.or(approve).or(deposit)).toBeVisible();
  if (await sw.isVisible()) await sw.click();
  await expect(approve.or(deposit)).toBeEnabled();
  if (await approve.isVisible()) {
    await approve.click();
    await expect(page.getByText("Approval confirmed. Now sign the deposit.")).toBeVisible({
      timeout: 180_000,
    });
    await expect(deposit).toBeEnabled();
  }
  return deposit;
}

test("hosted app: register, race two deposits on two networks, one settles, one is refunded", async ({
  browser,
}) => {
  const t0 = Date.now();
  const lap = (what: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${what}`);

  // Merchant: sign in with the wallet and register an invoice through the app.
  const m = await actor(browser, MERCHANT);
  await m.page.goto("/connect");
  await m.page.getByRole("button", { name: "Browser wallet" }).click();
  await expect(m.page.getByText(/Connected as/)).toBeVisible();
  await m.page.getByRole("button", { name: "Sign in with wallet" }).click();
  await expect(m.page.getByRole("heading", { name: "Overview" })).toBeVisible();
  lap("merchant signed in");

  const reference = `LIVE-${new Date().toISOString().slice(0, 16).replace(/\D/g, "")}`;
  await m.page.goto("/app/invoices/new");
  await m.page.getByLabel("Reference").fill(reference);
  await m.page.getByLabel("Title").fill("Hosted end-to-end check");
  await m.page.getByLabel("Amount due (USDC)").fill("1");
  await m.page.getByRole("button", { name: "Review terms" }).click();
  const sw = m.page.getByRole("button", { name: "Switch network" });
  const register = m.page.getByRole("button", { name: "Sign and register invoice" });
  await expect(sw.or(register)).toBeVisible();
  if (await sw.isVisible()) await sw.click();
  await register.click();
  await expect(m.page).toHaveURL(/\/app\/invoices\/[0-9a-f-]{36}/, { timeout: 180_000 });
  const invoiceUrl = m.page.url();
  lap(`invoice ${reference} registered`);
  await expect(m.page.getByText("Invoice ready. Share this link to accept USDC.")).toBeVisible({
    timeout: 600_000,
  });
  const link = new URL(await m.page.locator("span.mono", { hasText: "/pay/" }).first().innerText())
    .pathname;
  lap(`payment link open: ${link}`);

  // Two payers race on two networks.
  const a = await actor(browser, "payerA");
  const b = await actor(browser, "payerB");
  for (const p of [a, b]) {
    await p.page.goto(link);
    await p.page.getByRole("button", { name: "Browser wallet" }).click();
  }
  const aBefore = await usdc(84532, a.address);
  const bBefore = await usdc(1301, b.address);
  const depA = await prepareDeposit(a.page, "Base Sepolia");
  const depB = await prepareDeposit(b.page, "Unichain Sepolia");
  lap("both payers approved");
  await Promise.all([depA.click(), depB.click()]);
  lap("both deposits sent");

  const settled = /Payment settled\./;
  const returned = /USDC returned to your original wallet on (Base|Unichain) Sepolia\./;
  await expect(async () => {
    const texts = await Promise.all([a.page, b.page].map((p) => p.locator("body").innerText()));
    expect(texts.filter((t) => settled.test(t)).length).toBe(1);
    expect(texts.filter((t) => returned.test(t)).length).toBe(1);
  }).toPass({ timeout: 900_000, intervals: [5_000] });
  lap("one payer settled, the other refunded (as shown by the app)");

  // Chain truth: exactly one payer is out 1 USDC, the other is whole.
  const losses = [
    aBefore - (await usdc(84532, a.address)),
    bBefore - (await usdc(1301, b.address)),
  ];
  expect(losses.sort((x, y) => Number(x - y))).toEqual([0n, 1_000_000n]);
  lap("balances confirm one payment and one full refund");

  // Merchant view: Paid only after the release is confirmed.
  await m.page.goto(invoiceUrl);
  await expect(async () => {
    await m.page.reload();
    await expect(
      m.page.getByText("Paid. The invoice amount reached your receiving wallet."),
    ).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 300_000, intervals: [5_000] });
  lap("merchant invoice shows Paid");

  // Receipts open for both payers.
  for (const p of [a, b]) {
    const receipt = p.page.getByRole("link", { name: /receipt/i }).first();
    await expect(receipt).toBeVisible();
    await receipt.click();
    await expect(p.page.getByRole("heading", { name: /Receipt for invoice/ })).toBeVisible();
  }
  lap("both receipts render");

  await Promise.all([m.ctx.close(), a.ctx.close(), b.ctx.close()]);
});
