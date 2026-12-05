/**
 * Records the screen footage for the demo video: the hosted app on the public testnets, driven end to end
 * (merchant signs in and registers an invoice; two payers deposit at the same moment on two networks; one
 * is paid, one refunded). Each actor is its own browser context with its own screen recording, plus a
 * timeline of timestamps and element rectangles so the editor can zoom and underline the right things.
 *
 *   cd apps/web && node ../../node_modules/tsx/dist/cli.mjs e2e-live/demo-capture.ts <outDir>
 *
 * Wallets are EIP-1193 test wallets injected into the page (the same code path MetaMask uses); keystores
 * are decrypted in Node and keys never reach the page. It spends real testnet funds.
 */
import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Locator, type Page, type BrowserContext } from "@playwright/test";
import type { Address } from "viem";
import type { LocalAccount } from "viem/accounts";
import { readKeystore } from "../../../scripts/lib/keystore";
import { installWallet } from "../e2e/support/wallet";

const OUT = resolve(process.argv[2] ?? "../../../tallyback-demo/capture");
const BASE = process.env.LIVE_BASE_URL ?? "https://tallyback-chi.vercel.app";
const DIR = resolve(process.env.LIVE_KEYSTORE_DIR ?? "../../.secrets/keystores");
const PASSWORD = readFileSync(
  resolve(process.env.LIVE_KEYSTORE_PASSWORD_FILE ?? "../../.secrets/keystore.pass"),
  "utf8",
).trim();
const MERCHANT = process.env.LIVE_MERCHANT ?? "merchant3";
const PROOF_RUN = process.env.DEMO_PROOF_RUN ?? "competing-deposits-20261205T043313Z-712d";
const RPC: Record<number, string> = {
  84532: process.env.LIVE_BASE_RPC_URL ?? "https://base-sepolia-rpc.publicnode.com",
  1301: process.env.LIVE_UNICHAIN_RPC_URL ?? "https://sepolia.unichain.org",
  5318007: process.env.LIVE_LASNA_RPC_URL ?? "https://lasna-rpc.rnk.dev/",
};
const W = 1920;
const H = 1080;

mkdirSync(OUT, { recursive: true });

type Rect = { x: number; y: number; w: number; h: number };
interface Mark {
  name: string;
  t: number;
  rect?: Rect;
  note?: string;
}
interface Actor {
  name: string;
  page: Page;
  ctx: BrowserContext;
  address: Address;
  wallet: Awaited<ReturnType<typeof installWallet>>;
  start: number;
  marks: Mark[];
  moves: { t: number; x: number; y: number; click?: boolean }[];
}

/** A cursor drawn inside the page so the screen recording shows where the "user" points and clicks. */
const CURSOR = `
(() => {
  const mk = () => {
    if (document.getElementById('__cur')) return;
    const d = document.createElement('div');
    d.id = '__cur';
    d.style.cssText = 'position:fixed;left:0;top:0;width:30px;height:30px;z-index:2147483647;pointer-events:none;transform:translate(-100px,-100px);transition:none';
    d.innerHTML = '<svg width="30" height="30" viewBox="0 0 24 24" style="filter:drop-shadow(0 3px 6px rgba(0,0,0,.55))"><path d="M3 2l15 9-6.5 1.6L15 20l-2.8 1.3-3.4-7.3L3 18z" fill="#fff" stroke="#0a0c0b" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    document.documentElement.appendChild(d);
    const st = document.createElement('style');
    st.textContent = '@keyframes __rip{from{transform:scale(.3);opacity:.9}to{transform:scale(1.6);opacity:0}} html{scrollbar-width:none} ::-webkit-scrollbar{display:none}';
    document.head.appendChild(st);
    addEventListener('mousemove', (e) => { d.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'; }, true);
    addEventListener('mousedown', (e) => {
      const r = document.createElement('div');
      r.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;width:54px;height:54px;border-radius:50%;border:3px solid #6fdba5;left:' + (e.clientX - 27) + 'px;top:' + (e.clientY - 27) + 'px;animation:__rip .55s ease-out forwards';
      document.documentElement.appendChild(r);
      setTimeout(() => r.remove(), 600);
    }, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mk); else mk();
})();`;

function account(name: string): LocalAccount {
  return readKeystore(resolve(DIR, name), PASSWORD) as LocalAccount;
}

const ALL: Actor[] = [];
async function actor(browser: import("@playwright/test").Browser, name: string, keystore: string) {
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    recordVideo: { dir: resolve(OUT, "raw"), size: { width: W, height: H } },
    colorScheme: "dark",
  });
  const page = await ctx.newPage();
  const acct = account(keystore);
  // tsx wraps functions with a __name helper that does not exist in the page; define it before the wallet script.
  await page.addInitScript("window.__name = window.__name || ((f) => f);");
  const wallet = await installWallet(page, acct, 84532, RPC);
  await page.addInitScript(CURSOR);
  const a: Actor = {
    name,
    page,
    ctx,
    address: acct.address,
    wallet,
    start: Date.now(),
    marks: [],
    moves: [],
  };
  await page.mouse.move(W * 0.6, H * 0.6);
  ALL.push(a);
  return a;
}

const now = (a: Actor) => (Date.now() - a.start) / 1000;
async function rectOf(l: Locator): Promise<Rect | undefined> {
  try {
    const b = await l.first().boundingBox({ timeout: 2000 });
    return b ? { x: b.x, y: b.y, w: b.width, h: b.height } : undefined;
  } catch {
    return undefined;
  }
}
async function mark(a: Actor, name: string, l?: Locator, note?: string) {
  a.marks.push({ name, t: +now(a).toFixed(2), rect: l ? await rectOf(l) : undefined, note });
  console.log(`[${a.name}] ${now(a).toFixed(1)}s ${name}`);
}
/** Glide the cursor to the middle of the target, then click. */
/** Smooth-scroll so the target sits in the middle band of the screen, as a person would. */
async function reveal(a: Actor, l: Locator) {
  await l.first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    if (r.top < 140 || r.bottom > window.innerHeight - 170)
      window.scrollTo({
        top: window.scrollY + r.top - window.innerHeight / 2 + r.height / 2,
        behavior: "smooth",
      });
  });
  await a.page.waitForTimeout(900);
}
async function click(a: Actor, l: Locator) {
  await reveal(a, l);
  const r = await rectOf(l);
  if (!r) throw new Error("no box to click");
  const x = r.x + r.w / 2;
  const y = r.y + r.h / 2;
  a.moves.push({ t: +now(a).toFixed(2), x, y });
  await a.page.mouse.move(x, y, { steps: 28 });
  await a.page.waitForTimeout(250);
  a.moves.push({ t: +now(a).toFixed(2), x, y, click: true });
  await l.first().click();
}
async function type(a: Actor, l: Locator, text: string) {
  await click(a, l);
  await l.first().fill("");
  await l.first().pressSequentially(text, { delay: 55 });
}

async function usdc(chainId: number, who: Address) {
  const { createPublicClient, http, parseAbi } = await import("viem");
  const token =
    chainId === 84532
      ? "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
      : "0x31d0220469e10c4E71834a79b1f276d740d3768F";
  return createPublicClient({ transport: http(RPC[chainId]) }).readContract({
    address: token as Address,
    abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
    functionName: "balanceOf",
    args: [who],
  });
}

async function prepareDeposit(a: Actor, network: "Base Sepolia" | "Unichain Sepolia") {
  const p = a.page;
  await click(a, p.getByRole("radio", { name: new RegExp(network) }));
  const sw = p.getByRole("button", { name: "Switch network" });
  const approve = p.getByRole("button", { name: /^Approve \d+(\.\d+)? USDC$/ });
  const deposit = p.getByRole("button", { name: /Deposit \d+(\.\d+)? USDC/ });
  // The button changes as the page reads the chain (switch, then approve, then deposit); act on whichever
  // is enabled until the deposit button is ready.
  let approved = false;
  for (let i = 0; i < 120; i++) {
    if (
      await deposit
        .first()
        .isEnabled()
        .catch(() => false)
    )
      break;
    if (
      await sw
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      await click(a, sw);
    } else if (
      !approved &&
      (await approve
        .first()
        .isEnabled()
        .catch(() => false))
    ) {
      await mark(a, "approve-ready", approve);
      await click(a, approve);
      approved = true;
      await p.getByText("Approval confirmed. Now sign the deposit.").waitFor({ timeout: 180_000 });
      await mark(a, "approve-done", p.getByText("Approval confirmed. Now sign the deposit."));
    }
    await p.waitForTimeout(500);
  }
  await deposit.first().waitFor();
  return deposit;
}

async function main() {
  const browser = await chromium.launch({
    ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
  });
  const T0 = Date.now();

  // ---- Merchant: connect, sign in, register an invoice ----
  const m = await actor(browser, "merchant", MERCHANT);
  const p = m.page;
  await p.goto(`${BASE}/connect`);
  await p.waitForTimeout(1500);
  await mark(m, "connect-page", p.getByRole("button", { name: "Browser wallet" }));
  await click(m, p.getByRole("button", { name: "Browser wallet" }));
  await p.getByText(/Connected as/).waitFor();
  await mark(m, "connected", p.getByText(/Connected as/));
  await p.waitForTimeout(900);
  await click(m, p.getByRole("button", { name: "Sign in with wallet" }));
  await p.getByRole("heading", { name: "Overview" }).waitFor();
  await p.waitForTimeout(1200);
  await mark(m, "overview");

  const reference = `DEMO-${new Date().toISOString().slice(5, 16).replace(/\D/g, "")}`;
  await p.goto(`${BASE}/app/invoices/new`);
  await p.waitForTimeout(1200);
  await type(m, p.getByLabel("Reference"), reference);
  await type(m, p.getByLabel("Title"), "Brand design, final invoice");
  await type(m, p.getByLabel("Amount due (USDC)"), "1");
  await mark(m, "form-filled", p.getByLabel("Amount due (USDC)"));
  await click(m, p.getByRole("button", { name: "Review terms" }));
  const sw = p.getByRole("button", { name: "Switch network" });
  const register = p.getByRole("button", { name: "Sign and register invoice" });
  await sw.or(register).first().waitFor();
  await mark(m, "review", register);
  if (await sw.isVisible()) await click(m, sw);
  await register.waitFor();
  await click(m, register);
  await mark(m, "register-sent");
  await p.waitForURL(/\/app\/invoices\/[0-9a-f-]{36}/, { timeout: 180_000 });
  const invoiceUrl = p.url();
  await mark(m, "registered-url");
  const ready = p.getByText("Invoice ready. Share this link to accept USDC.");
  await ready.waitFor({ timeout: 600_000 });
  await mark(m, "ready", ready);
  const linkEl = p.locator("span.mono", { hasText: "/pay/" }).first();
  const link = new URL(await linkEl.innerText()).pathname;
  await mark(m, "link", linkEl, link);

  // ---- Two payers, recorded together ----
  const a = await actor(browser, "payerA", "payerA");
  const b = await actor(browser, "payerB", "payerB");
  for (const x of [a, b]) {
    await x.page.goto(`${BASE}${link}`);
    await x.page.waitForTimeout(1500);
    await mark(x, "pay-page", x.page.getByRole("button", { name: "Browser wallet" }));
    await click(x, x.page.getByRole("button", { name: "Browser wallet" }));
    await x.page.waitForTimeout(800);
  }
  const aBefore = await usdc(84532, a.address);
  const bBefore = await usdc(1301, b.address);
  const [depA, depB] = await Promise.all([
    prepareDeposit(a, "Base Sepolia"),
    prepareDeposit(b, "Unichain Sepolia"),
  ]);
  await a.page.waitForTimeout(800);
  await mark(a, "deposit-ready", depA);
  await mark(b, "deposit-ready", depB);
  // Move both cursors, then press both buttons together.
  await Promise.all([reveal(a, depA), reveal(b, depB)]);
  const ra = (await rectOf(depA))!;
  const rb = (await rectOf(depB))!;
  await Promise.all([
    a.page.mouse.move(ra.x + ra.w / 2, ra.y + ra.h / 2, { steps: 24 }),
    b.page.mouse.move(rb.x + rb.w / 2, rb.y + rb.h / 2, { steps: 24 }),
  ]);
  a.moves.push({ t: +now(a).toFixed(2), x: ra.x + ra.w / 2, y: ra.y + ra.h / 2, click: true });
  b.moves.push({ t: +now(b).toFixed(2), x: rb.x + rb.w / 2, y: rb.y + rb.h / 2, click: true });
  await mark(a, "deposit-click");
  await mark(b, "deposit-click");
  await Promise.all([depA.click(), depB.click()]);

  const settled = /Payment settled\./;
  const returned = /USDC returned to your original wallet on (Base|Unichain) Sepolia\./;
  const seen = new Set<string>();
  const deadline = Date.now() + 900_000;
  while (Date.now() < deadline) {
    const texts = await Promise.all([a, b].map((x) => x.page.locator("body").innerText()));
    for (const [i, x] of [a, b].entries()) {
      if (settled.test(texts[i]!) && !seen.has(`${x.name}-s`)) {
        seen.add(`${x.name}-s`);
        await mark(x, "settled", x.page.getByText(settled));
      }
      if (returned.test(texts[i]!) && !seen.has(`${x.name}-r`)) {
        seen.add(`${x.name}-r`);
        await mark(x, "refunded", x.page.getByText(returned));
      }
    }
    if (
      seen.size >= 2 &&
      [...seen].some((s) => s.endsWith("-s")) &&
      [...seen].some((s) => s.endsWith("-r"))
    )
      break;
    await a.page.waitForTimeout(1000);
  }
  if (seen.size < 2) throw new Error("race did not resolve in time");
  const losses = [
    aBefore - (await usdc(84532, a.address)),
    bBefore - (await usdc(1301, b.address)),
  ];
  console.log("USDC out of each payer:", losses.map(String));
  await a.page.waitForTimeout(3500);

  // ---- Merchant: Paid, then payments and a payment's transactions ----
  await p.goto(invoiceUrl);
  const paid = p.getByText("Paid. The invoice amount reached your receiving wallet.");
  for (let i = 0; i < 80; i++) {
    if (await paid.isVisible().catch(() => false)) break;
    await p.waitForTimeout(4000);
    await p.reload();
  }
  await p.waitForTimeout(800);
  await mark(m, "paid", paid);
  await p.waitForTimeout(2500);
  await p.goto(`${BASE}/app/payments`);
  await p.waitForTimeout(1800);
  await mark(m, "payments");
  const firstRow = p.locator("table tbody tr a").first();
  if (await firstRow.count()) {
    await click(m, firstRow);
    await p.waitForTimeout(2200);
    await mark(m, "payment-detail");
  }

  // Receipts for both payers.
  for (const x of [a, b]) {
    const receipt = x.page.getByRole("link", { name: /receipt/i }).first();
    if (await receipt.count()) {
      await click(x, receipt);
      await x.page.getByRole("heading", { name: /Receipt for invoice/ }).waitFor();
      await x.page.waitForTimeout(1800);
      await mark(x, "receipt");
    }
  }

  // ---- Recorded proof run, no wallet ----
  const v = await actor(browser, "viewer", "payerA");
  await v.page.goto(`${BASE}/proof/${PROOF_RUN}`);
  await v.page.waitForTimeout(2500);
  await mark(v, "proof-top", v.page.locator("#result"));
  await v.page.mouse.wheel(0, 520);
  await v.page.waitForTimeout(1500);
  await mark(v, "proof-scrolled", v.page.locator("#result"));
  await v.page.waitForTimeout(1500);

  // ---- Save videos and the timeline ----
  const actors = [m, a, b, v];
  const files: Record<string, string> = {};
  for (const x of actors) {
    const vp = x.page.video();
    await x.ctx.close();
    if (vp) {
      const src = await vp.path();
      const dest = resolve(OUT, `${x.name}.webm`);
      copyFileSync(src, dest);
      files[x.name] = dest;
    }
  }
  writeFileSync(
    resolve(OUT, "timeline.json"),
    JSON.stringify(
      {
        link,
        reference,
        invoiceUrl,
        wallets: { merchant: m.address, payerA: a.address, payerB: b.address },
        sent: { payerA: a.wallet.sent, payerB: b.wallet.sent, merchant: m.wallet.sent },
        losses: losses.map(String),
        elapsedSec: (Date.now() - T0) / 1000,
        actors: Object.fromEntries(
          actors.map((x) => [
            x.name,
            { startedAtMs: x.start, marks: x.marks, moves: x.moves, file: files[x.name] },
          ]),
        ),
      },
      null,
      2,
    ),
  );
  await browser.close();
  console.log("captured", Object.keys(files).join(", "), "in", OUT);
}

main().catch(async (e) => {
  console.error(e);
  for (const x of ALL)
    await x.page.screenshot({ path: resolve(OUT, `error-${x.name}.png`) }).catch(() => undefined);
  process.exit(1);
});
