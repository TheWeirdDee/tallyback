import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { Address, Hex } from "viem";
import {
  chainEvents,
  deposits,
  invoiceChains,
  invoices,
  operations,
  outbox,
  users,
  webhookDeliveries,
  webhookTargets,
  webhooks,
  workspaces,
  type DbHandle,
} from "@tallyback/database";
import {
  BASE_SEPOLIA_ID,
  InvoicePhase,
  UNICHAIN_SEPOLIA_ID,
  computeInvoiceId,
  computeTermsHash,
  registryOf,
} from "@tallyback/shared";
import { encryptSecret, verifyWebhook } from "@tallyback/shared/node";
import {
  Transport,
  approveAndDeposit,
  buildTerms,
  getInvoice,
  registerInvoice,
  startDevnet,
  usdcBalance,
  type Devnet,
} from "@tallyback/devnet";
import { startWorker, type RunningWorker } from "../src/worker";
import { createLogger } from "../src/log";
import { createTestDb, startReceiver, waitFor } from "./helpers";

const USDC = 1_000_000n;
const KEY = "ab".repeat(32);
const SECRET = "whsec_test_secret";
const log = createLogger("silent");

let dn: Devnet;
let tx: Transport;
let db: DbHandle;
let drop: () => Promise<void>;
let dbUrl: string;
let worker: RunningWorker;
let workspaceId: string;
let receiver: Awaited<ReturnType<typeof startReceiver>>;

async function newWorker(): Promise<RunningWorker> {
  return startWorker({
    databaseUrl: dbUrl,
    db,
    manifest: dn.manifest,
    rpc: { base: dn.base.rpc, unichain: dn.unichain.rpc, lasna: dn.lasna.rpc },
    confirmation: { base: "included", unichain: "included" },
    pollMs: 60_000, // cycles are driven explicitly by the test
    logRange: 500,
    encryptionKey: KEY,
    urlPolicy: { allowPrivateNetworks: true, allowInsecure: true },
    webhookTimeoutMs: 3000,
    log,
    healthEveryMs: 3_600_000,
  });
}

/** What the API does at draft time: a private row keyed by the canonical on-chain id. */
async function draftFor(terms: ReturnType<typeof buildTerms>): Promise<Hex> {
  const coordinator = dn.manifest.lasna.coordinator.address as Address;
  const invoiceId = computeInvoiceId({ coordinator, merchant: terms.merchant, salt: terms.salt });
  const termsHash = computeTermsHash(invoiceId, terms, registryOf(dn.manifest));
  const [row] = await db.db
    .insert(invoices)
    .values({
      workspaceId,
      publicId: `pub_${Math.random().toString(36).slice(2)}`,
      onchainId: invoiceId,
      merchant: terms.merchant.toLowerCase(),
      salt: terms.salt,
      termsHash,
      amountRaw: terms.amount.toString(),
      expiresAt: new Date(Number(terms.expiresAt) * 1000),
      chainMask: terms.chainMask,
      recipientBase: terms.baseRecipient.toLowerCase(),
      recipientUnichain: terms.unichainRecipient.toLowerCase(),
      metadataHash: terms.metadataHash,
      termsJson: {},
      reference: "INV-1",
      title: "Test invoice",
    })
    .returning();
  for (const [cid, recipient, escrow, token] of [
    [
      BigInt(BASE_SEPOLIA_ID),
      terms.baseRecipient,
      dn.manifest.base.escrow.address,
      dn.manifest.base.token.address,
    ],
    [
      BigInt(UNICHAIN_SEPOLIA_ID),
      terms.unichainRecipient,
      dn.manifest.unichain.escrow.address,
      dn.manifest.unichain.token.address,
    ],
  ] as const) {
    if (
      (cid === BigInt(BASE_SEPOLIA_ID) && terms.chainMask & 1) ||
      (cid === BigInt(UNICHAIN_SEPOLIA_ID) && terms.chainMask & 2)
    ) {
      await db.db.insert(invoiceChains).values({
        invoiceId: row!.id,
        chainId: cid,
        escrow: escrow.toLowerCase(),
        token: token.toLowerCase(),
        recipient: recipient.toLowerCase(),
      });
    }
  }
  expect(termsHash, "off-chain terms hash must equal the chain's").toBeTruthy();
  return invoiceId;
}

beforeAll(async () => {
  const t0 = await createTestDb();
  db = t0.handle;
  drop = t0.drop;
  dbUrl = t0.url;
  dn = await startDevnet();
  tx = new Transport(dn);
  await tx.start();
  for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID]) {
    await dn.fundPayer(id, dn.accounts.payerA.address, 1_000n * USDC);
    await dn.fundPayer(id, dn.accounts.payerB.address, 1_000n * USDC);
  }
  const [u] = await db.db
    .insert(users)
    .values({ wallet: dn.accounts.merchant.address.toLowerCase() })
    .returning();
  const [w] = await db.db
    .insert(workspaces)
    .values({ ownerId: u!.id, name: "Test", slug: "test-ws" })
    .returning();
  workspaceId = w!.id;
  receiver = await startReceiver([500]); // first delivery fails, to prove retry
  const [hook] = await db.db
    .insert(webhooks)
    .values({
      workspaceId,
      url: receiver.url,
      events: ["*"],
      secretEnc: encryptSecret(SECRET, KEY),
    })
    .returning();
  void hook;
  worker = await newWorker();
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await tx?.stop();
  await dn?.stop();
  await receiver?.close();
  await drop?.();
});

describe("worker indexes real chain events into projections, outbox and webhooks", () => {
  let invoiceId: Hex;
  const terms = () => buildTerms(dn, { amountRaw: 10n * USDC });

  it("projects activation from real events and emits registered and opened once", async () => {
    const t = terms();
    invoiceId = await draftFor(t);
    expect((await registerInvoice(dn, t)).invoiceId).toBe(invoiceId);
    await tx.settle();
    await worker.catchUp();

    const row = (await db.db.select().from(invoices).where(eq(invoices.onchainId, invoiceId)))[0]!;
    expect(row.lifecycle).toBe("REGISTERED");
    expect(row.phase).toBe(InvoicePhase.Open);
    expect(row.openAckMask).toBe(3);
    const chain = await db.db
      .select()
      .from(invoiceChains)
      .where(eq(invoiceChains.invoiceId, row.id));
    expect(chain.every((c) => c.openState === "ACKED")).toBe(true);

    const ev = await db.db.select().from(outbox);
    expect(ev.map((e) => e.type).sort()).toEqual(["invoice.opened", "invoice.registered"]);
    // The projection matches the contract's own view.
    const onchain = await getInvoice(dn, invoiceId);
    expect(onchain.phase).toBe(row.phase);
    expect(onchain.termsHash).toBe(row.termsHash);
  }, 60_000);

  it("settles a two-chain race once, refunds the loser, and delivers a signed settled webhook after a 5xx retry", async () => {
    tx.holdObserve = true;
    tx.holdDeliver = true;
    const inv = await getInvoice(dn, invoiceId);
    const a = await approveAndDeposit(
      dn,
      BASE_SEPOLIA_ID,
      dn.accounts.payerA,
      invoiceId,
      inv.termsHash,
      10n * USDC,
    );
    const b = await approveAndDeposit(
      dn,
      UNICHAIN_SEPOLIA_ID,
      dn.accounts.payerB,
      invoiceId,
      inv.termsHash,
      10n * USDC,
    );
    // Both escrows hold a deposit before either is decided.
    expect(await usdcBalance(dn, BASE_SEPOLIA_ID, dn.manifest.base.escrow.address as Address)).toBe(
      10n * USDC,
    );
    expect(
      await usdcBalance(dn, UNICHAIN_SEPOLIA_ID, dn.manifest.unichain.escrow.address as Address),
    ).toBe(10n * USDC);
    tx.holdObserve = false;
    tx.holdDeliver = false;
    await tx.settle();
    await worker.catchUp();

    const deps = await db.db
      .select()
      .from(deposits)
      .where(eq(deposits.invoiceOnchainId, invoiceId));
    expect(deps).toHaveLength(2);
    expect(deps.filter((d) => d.decision === 1)).toHaveLength(1);
    const loser = deps.find((d) => d.decision === 2)!;
    const winner = deps.find((d) => d.decision === 1)!;
    expect(winner.status).toBe("SETTLED");
    expect(loser.status).toBe("REFUNDED");
    expect(loser.refundedConfirmedRaw).toBe((10n * USDC).toString());
    expect(winner.releasedConfirmedRaw).toBe((10n * USDC).toString());
    // Deposit tx hashes are the real ones.
    expect([a.depositTx.toLowerCase(), b.depositTx.toLowerCase()]).toContain(winner.sourceTx);

    const inv2 = (await db.db.select().from(invoices).where(eq(invoices.onchainId, invoiceId)))[0]!;
    expect(inv2.phase).toBe(InvoicePhase.Committed);
    expect(inv2.winnerDepositId).toBe(winner.depositId);
    const ops = await db.db
      .select()
      .from(operations)
      .where(eq(operations.invoiceOnchainId, invoiceId));
    expect(ops.filter((o) => o.kind === 4)).toHaveLength(1); // exactly one release

    const settled = await db.db.select().from(outbox).where(eq(outbox.type, "invoice.settled"));
    expect(settled).toHaveLength(1);
    expect((settled[0]!.payload as { txHash: string }).txHash).toBe(
      (await db.db.select().from(operations).where(eq(operations.kind, 4)))[0]!.appliedTx,
    );

    // First attempt hit a 500; make the retry due and run the dispatcher again.
    await waitFor(
      async () => (await db.db.select().from(webhookDeliveries)).length > 0,
      10_000,
      "first delivery",
    );
    const t = (
      await db.db.select().from(webhookTargets).where(eq(webhookTargets.status, "PENDING"))
    )[0];
    if (t) {
      await db.db.update(webhookTargets).set({ nextAttemptAt: new Date(Date.now() - 1000) });
    }
    for (let i = 0; i < 6; i++) await worker.cycle();
    const settledBodies = receiver.received.filter(
      (r) => JSON.parse(r.body).type === "invoice.settled",
    );
    expect(settledBodies.length).toBeGreaterThanOrEqual(1);
    for (const r of receiver.received) {
      const v = verifyWebhook(SECRET, r.body, r.headers["tallyback-signature"] as string);
      expect(v).toEqual({ ok: true });
    }
    // The event id is stable across every attempt of the same event.
    const ids = receiver.received.map((r) => JSON.parse(r.body).id as string);
    const firstFailed = (
      await db.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.statusCode, 500))
    )[0];
    expect(firstFailed).toBeTruthy();
    expect(ids.filter((id) => id === firstFailed!.eventId).length).toBeGreaterThanOrEqual(2);
  }, 90_000);

  it("a restarted worker catches up without duplicating events, totals or webhook identities", async () => {
    const before = {
      events: (await db.db.select({ n: sql<number>`count(*)` }).from(chainEvents))[0]!.n,
      outbox: (await db.db.select({ n: sql<number>`count(*)` }).from(outbox))[0]!.n,
      deps: (await db.db.select().from(deposits)).map((d) => [
        d.depositId,
        d.status,
        d.releasedConfirmedRaw,
        d.refundedConfirmedRaw,
      ]),
    };
    await worker.stop();
    worker = await newWorker();
    await worker.catchUp();
    // Force a full re-projection from scratch: results must be identical.
    await db.db.delete(deposits);
    await db.db.delete(operations);
    const { projectionDirty } = await import("@tallyback/database");
    await db.db
      .insert(projectionDirty)
      .values({ invoiceOnchainId: invoiceId })
      .onConflictDoNothing();
    await worker.catchUp();
    const after = {
      events: (await db.db.select({ n: sql<number>`count(*)` }).from(chainEvents))[0]!.n,
      outbox: (await db.db.select({ n: sql<number>`count(*)` }).from(outbox))[0]!.n,
      deps: (await db.db.select().from(deposits)).map((d) => [
        d.depositId,
        d.status,
        d.releasedConfirmedRaw,
        d.refundedConfirmedRaw,
      ]),
    };
    expect(Number(after.events)).toBe(Number(before.events));
    expect(Number(after.outbox)).toBe(Number(before.outbox));
    expect(after.deps.sort()).toEqual(before.deps.sort());
  }, 90_000);
});
