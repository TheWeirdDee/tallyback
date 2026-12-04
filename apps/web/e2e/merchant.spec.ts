import { createServer, type Server } from "node:http";
import { expect, test } from "@playwright/test";
import { verifyWebhook } from "@tallyback/sdk";
import { actor, createInvoice, pay, signIn, type Actor } from "./support/app";
import { API } from "./support/chain";

test.describe.configure({ mode: "serial" });

let merchant: Actor;
let link: string;

test.beforeAll(async ({ browser }) => {
  merchant = await actor(browser, "merchant2");
  await signIn(merchant.page);
});
test.afterAll(async () => merchant?.ctx.close());

test("a signed-out visitor to the workspace is asked to sign in", async ({ browser }) => {
  const anon = await browser.newContext({ baseURL: "http://localhost:3000" });
  const page = await anon.newPage();
  await page.goto("/app/invoices");
  await expect(page.getByRole("heading", { name: "Sign in to continue" })).toBeVisible();
  await page.getByRole("link", { name: "Connect wallet" }).click();
  await expect(page).toHaveURL(/\/connect/);
  await expect(page.getByRole("heading", { name: "Connect your wallet" })).toBeVisible();
  await anon.close();
});

test("empty workspace shows honest zero states", async () => {
  const p = merchant.page;
  await p.goto("/app/payments");
  await expect(p.getByText("No deposits received.")).toBeVisible();
  await p.goto("/app/refunds");
  await expect(p.getByText("No refunds recorded.")).toBeVisible();
  await p.goto("/app/invoices");
  await expect(p.getByText("No invoices yet.")).toBeVisible();
  await p.goto("/app/analytics");
  await expect(p.getByText("Not enough completed payments").first()).toBeVisible();
});

test("webhooks and API keys: one-time secrets, signed deliveries, scoped keys", async ({
  browser,
}) => {
  // A real local receiver that verifies the signature of every delivery.
  const received: { body: string; sig: string | undefined }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      received.push({ body, sig: req.headers["tallyback-signature"] as string | undefined });
      res.statusCode = 200;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;

  const p = merchant.page;
  await p.goto("/app/settings/developers");

  // API key: the full secret is shown once, works with Bearer auth, and stops working when revoked.
  await p.getByLabel("Key name").fill("e2e reader");
  await p.getByRole("button", { name: "Create key" }).click();
  const keySecret = (await p.getByTestId("one-time-secret").innerText()).trim();
  expect(keySecret).toMatch(/^tbk_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{32,}$/);
  await p.getByRole("button", { name: "I have stored it" }).click();
  await expect(p.getByText(keySecret)).toHaveCount(0);
  const wid = await p.evaluate(
    async () =>
      ((await (await fetch("/api/v1/me")).json()) as { data: { workspaces: { id: string }[] } })
        .data.workspaces[0]!.id,
  );
  const ok = await fetch(`${API}/api/v1/workspaces/${wid}/invoices`, {
    headers: { authorization: `Bearer ${keySecret}` },
  });
  expect(ok.status).toBe(200);
  // Keys cannot manage keys or webhooks: only the signed-in owner can.
  const denied = await fetch(`${API}/api/v1/workspaces/${wid}/keys`, {
    headers: { authorization: `Bearer ${keySecret}` },
  });
  expect([401, 403]).toContain(denied.status);
  p.once("dialog", (d) => void d.accept());
  await p.getByRole("button", { name: "Revoke key e2e reader" }).click();
  await expect(p.getByText("Revoked")).toBeVisible();
  expect(
    (
      await fetch(`${API}/api/v1/workspaces/${wid}/invoices`, {
        headers: { authorization: `Bearer ${keySecret}` },
      })
    ).status,
  ).toBe(401);

  // Webhook endpoint: private and plain-http endpoints are refused in production; here the dev stack allows them.
  await p.getByLabel("Endpoint URL").fill(`http://127.0.0.1:${port}/hook`);
  await p.getByRole("button", { name: "Add endpoint" }).click();
  const hookSecret = (await p.getByTestId("one-time-secret").innerText()).trim();
  await p.getByRole("button", { name: "I have stored it" }).click();
  expect(hookSecret.length).toBeGreaterThan(20);

  // Pay an invoice end to end and expect signed events.
  link = await createInvoice(p, { reference: "E2E-HOOK-1", amount: "1.50" });
  const payer = await actor(browser, "payerA");
  await payer.page.goto(link);
  await payer.page.getByRole("button", { name: "Browser wallet" }).click();
  await pay(payer.page, "Unichain Sepolia");
  await expect(payer.page.getByText(/Payment settled\./).first()).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => received.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(3);

  const types: string[] = [];
  for (const r of received) {
    expect(verifyWebhook(hookSecret, r.body, r.sig)).toEqual({ ok: true });
    types.push((JSON.parse(r.body) as { type: string }).type);
  }
  expect(types).toContain("invoice.registered");
  expect(types).toContain("deposit.received");
  expect(types).toContain("invoice.settled");
  // A tampered body never verifies.
  expect(verifyWebhook(hookSecret, received[0]!.body + " ", received[0]!.sig)).toMatchObject({
    ok: false,
  });

  // Delivery attempts are visible and a delivery can be sent again with the same event id.
  await p.goto("/app/settings/developers");
  await p.getByRole("button", { name: "Deliveries" }).click();
  await expect(p.getByText("HTTP 200").first()).toBeVisible();
  const n = received.length;
  const firstType = types[0]!;
  await p
    .getByRole("button", { name: `Send ${firstType} again` })
    .first()
    .click();
  await expect.poll(() => received.length, { timeout: 30_000 }).toBeGreaterThan(n);
  const ids = received.map((r) => (JSON.parse(r.body) as { id: string }).id);
  expect(new Set(ids).size).toBeLessThan(ids.length);

  await payer.ctx.close();
  await new Promise((r) => server.close(r));
});

test("payments, refunds and analytics reconcile to the payment that settled", async () => {
  const p = merchant.page;
  await p.goto("/app/payments");
  const row = p.getByRole("row", { name: /E2E-HOOK-1/ });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Settled the invoice");
  await row.getByRole("link", { name: /1\.50 USDC/ }).click();
  await expect(p.getByRole("heading", { name: /Deposit of 1\.50 USDC/ })).toBeVisible();
  await expect(p.getByText("Release")).toBeVisible();
  await expect(p.getByText("Confirmed").first()).toBeVisible();

  await p.goto("/app/analytics");
  await expect(p.getByText("1.50 USDC").first()).toBeVisible();
  await p.goto("/app/health");
  await expect(p.getByRole("heading", { name: "Reactive Lasna" })).toBeVisible();
  await expect(p.getByText(/Overall:/)).toBeVisible();
});

test("settings save and persist", async () => {
  const p = merchant.page;
  await p.goto("/app/settings");
  await p.getByLabel("Merchant name shown to payers").fill("E2E Studio");
  await p.getByLabel("Default expiry (hours)").fill("0");
  await p.getByRole("button", { name: "Save settings" }).click();
  await expect(p.getByText("Enter a whole number of hours between 1 and 720.")).toBeVisible();
  await p.getByLabel("Default expiry (hours)").fill("48");
  await p.getByRole("button", { name: "Save settings" }).click();
  await expect(p.getByText("Settings saved.")).toBeVisible();
  await p.reload();
  await expect(p.getByLabel("Merchant name shown to payers")).toHaveValue("E2E Studio");
  await expect(p.getByLabel("Default expiry (hours)")).toHaveValue("48");
});

test("merchant can verify and import a registered invoice from the invoice list", async () => {
  const p = merchant.page;
  await createInvoice(p, { reference: "E2E-IMPORT-1", amount: "2.00" });
  const detailPath = new URL(p.url()).pathname;
  const id = detailPath.split("/").at(-1)!;
  const me = (await (await p.request.get("/api/v1/me")).json()) as {
    data: { workspaces: { id: string }[] };
  };
  const wid = me.data.workspaces[0]!.id;
  const detail = (await (
    await p.request.get(`/api/v1/workspaces/${wid}/invoices/${id}`)
  ).json()) as { data: { invoiceId: string } };
  await p.goto("/app/invoices");
  await p.getByRole("button", { name: "Import invoice", exact: true }).click();
  const dialog = p.getByRole("dialog");
  await dialog.getByLabel("On-chain invoice ID").fill(detail.data.invoiceId);
  await dialog.getByRole("button", { name: "Verify and import" }).click();
  await expect(p).toHaveURL(new RegExp(`${detailPath}$`));
  await expect(p.getByRole("heading", { name: /E2E-IMPORT-1/ })).toBeVisible();
});

test("cancelling an unpaid invoice closes the payment link", async ({ browser }) => {
  const p = merchant.page;
  const l = await createInvoice(p, { reference: "E2E-CANCEL-1", amount: "4.00" });
  await p.getByRole("button", { name: "Cancel invoice" }).click();
  await expect(
    p.getByText(
      "Cancel this unpaid invoice? A payment already accepted by Reactive will still settle.",
    ),
  ).toBeVisible();
  await p.getByRole("button", { name: "Sign cancellation" }).click();
  await expect(
    p.getByText("Cancellation submitted. A competing payment may settle first."),
  ).toBeVisible({ timeout: 30_000 });
  await expect(p.getByText("You cancelled this invoice.")).toBeVisible({ timeout: 60_000 });
  const anon = await browser.newContext({ baseURL: "http://localhost:3000" });
  const page = await anon.newPage();
  await page.goto(l);
  await expect(
    page.getByText("The merchant cancelled this invoice. Ask for a new payment link."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /Deposit|Approve/ })).toHaveCount(0);
  await anon.close();
});
