import { expect, test } from "@playwright/test";
import { accounts, actor, createInvoice, pay, prepareDeposit, signIn } from "./support/app";
import { usdcBalance } from "./support/chain";

const USDC = 1_000_000n;

test.describe.configure({ mode: "serial" });

test("merchant registers an invoice, a payer on Base settles it, and the receipt is real", async ({
  browser,
}) => {
  const merchant = await actor(browser, "merchant");
  await signIn(merchant.page);
  const link = await createInvoice(merchant.page, { reference: "E2E-BASE-1", amount: "2.00" });
  expect(link).toMatch(/^\/pay\/[A-Za-z0-9_-]{20,}$/);

  const before = await usdcBalance(84532, accounts.merchant.address);
  const payer = await actor(browser, "payerA");
  await payer.page.goto(link);
  await expect(payer.page.getByRole("heading", { name: "Pay invoice E2E-BASE-1" })).toBeVisible();
  await expect(
    payer.page.getByText(
      "Testnet only. These tokens have no monetary value. Do not send real funds.",
    ),
  ).toBeVisible();
  await payer.page.getByRole("button", { name: "Browser wallet" }).click();
  await pay(payer.page, "Base Sepolia");
  await expect(
    payer.page
      .getByText(/Payment settled\. 2(\.00)? USDC reached the merchant on Base Sepolia\./)
      .first(),
  ).toBeVisible({ timeout: 90_000 });

  const after = await usdcBalance(84532, accounts.merchant.address);
  expect(after - before).toBe(2n * USDC);
  expect(payer.wallet.sent.length).toBeGreaterThanOrEqual(1);

  // Receipt page and PDF come from verified chain records.
  await payer.page.getByRole("link", { name: "Download receipt" }).click();
  await expect(
    payer.page.getByRole("heading", { name: "Receipt for invoice E2E-BASE-1" }),
  ).toBeVisible();
  const [download] = await Promise.all([
    payer.page.waitForEvent("download"),
    payer.page.getByRole("link", { name: "Download PDF" }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^receipt-[0-9a-f]{8}\.pdf$/);

  // The merchant's own view shows the invoice as paid.
  await merchant.page.reload();
  await expect(
    merchant.page.getByText("Paid. The invoice amount reached your receiving wallet."),
  ).toBeVisible({ timeout: 60_000 });

  // A settled invoice no longer takes payments.
  await payer.page.goto(link);
  await expect(
    payer.page.getByText("This invoice is already paid. No further payment is needed."),
  ).toBeVisible();
  await merchant.ctx.close();
  await payer.ctx.close();
});

test("two payers on two networks race: one settles, the other is returned in full on its own network", async ({
  browser,
}) => {
  const merchant = await actor(browser, "merchant");
  await signIn(merchant.page);
  const link = await createInvoice(merchant.page, { reference: "E2E-RACE-1", amount: "3.00" });
  const a = await actor(browser, "payerA");
  const b = await actor(browser, "payerB");
  for (const p of [a, b]) {
    await p.page.goto(link);
    await p.page.getByRole("button", { name: "Browser wallet" }).click();
  }
  const aBefore = await usdcBalance(84532, accounts.payerA.address);
  const bBefore = await usdcBalance(1301, accounts.payerB.address);
  // Both payers approve first, then press Deposit together, so both deposits are in escrow before Reactive decides.
  const [depA, depB] = [
    await prepareDeposit(a.page, "Base Sepolia"),
    await prepareDeposit(b.page, "Unichain Sepolia"),
  ];
  await Promise.all([depA.click(), depB.click()]);

  const settled = /Payment settled\./;
  const returned = /USDC returned to your original wallet on (Base|Unichain) Sepolia\./;
  await expect(async () => {
    const texts = await Promise.all([
      a.page.locator("body").innerText(),
      b.page.locator("body").innerText(),
    ]);
    const nSettled = texts.filter((t) => settled.test(t)).length;
    const nReturned = texts.filter((t) => returned.test(t)).length;
    expect(nSettled).toBe(1);
    expect(nReturned).toBe(1);
  }).toPass({ timeout: 120_000, intervals: [1000] });

  // Funds: exactly one payer is out the invoice amount, the other is whole (fees are paid in ETH, not USDC).
  const aAfter = await usdcBalance(84532, accounts.payerA.address);
  const bAfter = await usdcBalance(1301, accounts.payerB.address);
  const losses = [aBefore - aAfter, bBefore - bAfter].sort((x, y) => Number(x - y));
  expect(losses).toEqual([0n, 3n * USDC]);
  await merchant.ctx.close();
  await a.ctx.close();
  await b.ctx.close();
});

test("a rejected wallet request is recoverable and sends nothing", async ({ browser }) => {
  const merchant = await actor(browser, "merchant");
  await signIn(merchant.page);
  const link = await createInvoice(merchant.page, { reference: "E2E-REJECT-1", amount: "1.00" });
  const payer = await actor(browser, "payerC");
  await payer.page.goto(link);
  await payer.page.getByRole("button", { name: "Browser wallet" }).click();
  await payer.page.getByRole("radio", { name: /Base Sepolia/ }).check();
  // The payer has no allowance yet, so the first wallet request is the approval. Decline it.
  const approve = payer.page.getByRole("button", { name: /^Approve \d+(\.\d+)? USDC$/ });
  await expect(approve).toBeEnabled({ timeout: 30_000 });
  payer.wallet.rejectNext();
  await approve.click();
  await expect(
    payer.page.getByText("You declined the wallet request. No new transaction was submitted."),
  ).toBeVisible();
  expect(payer.wallet.sent).toHaveLength(0);
  // Nothing was lost: the same page continues and the payment completes.
  await pay(payer.page, "Base Sepolia");
  await expect(payer.page.getByText(/Payment settled\./).first()).toBeVisible({ timeout: 90_000 });
  await merchant.ctx.close();
  await payer.ctx.close();
});
