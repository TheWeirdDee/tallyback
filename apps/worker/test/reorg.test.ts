import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Address } from "viem";
import {
  chainEvents,
  deposits,
  invoices,
  outbox,
  projectionConflicts,
  users,
  workspaces,
  webhooks,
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
import { encryptSecret } from "@tallyback/shared/node";
import {
  Transport,
  approveAndDeposit,
  buildTerms,
  getInvoice,
  registerInvoice,
  startDevnet,
  type Devnet,
} from "@tallyback/devnet";
import { startWorker, type RunningWorker } from "../src/worker";
import { createLogger } from "../src/log";
import { createTestDb } from "./helpers";

const USDC = 1_000_000n;
const KEY = "ab".repeat(32);
let dn: Devnet;
let tx: Transport;
let db: DbHandle;
let drop: () => Promise<void>;
let worker: RunningWorker;

beforeAll(async () => {
  const t = await createTestDb("tb_reorg");
  db = t.handle;
  drop = t.drop;
  dn = await startDevnet();
  for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID]) {
    await dn.fundPayer(id, dn.accounts.payerA.address, 1_000n * USDC);
    await dn.fundPayer(id, dn.accounts.payerB.address, 1_000n * USDC);
  }
  worker = await startWorker({
    databaseUrl: t.url,
    db,
    manifest: dn.manifest,
    rpc: { base: dn.base.rpc, unichain: dn.unichain.rpc, lasna: dn.lasna.rpc },
    confirmation: { base: "included", unichain: "included" },
    pollMs: 60_000,
    logRange: 500,
    encryptionKey: KEY,
    urlPolicy: { allowPrivateNetworks: true, allowInsecure: true },
    webhookTimeoutMs: 2000,
    log: createLogger("silent"),
    healthEveryMs: 3_600_000,
  });
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await tx?.stop();
  await dn?.stop();
  await drop?.();
});

describe("reorg handling", () => {
  it("rewinds, keeps orphaned events as evidence, reports a settlement review, then re-settles under a new event id", async () => {
    const [u] = await db.db
      .insert(users)
      .values({ wallet: dn.accounts.merchant.address.toLowerCase() })
      .returning();
    const [w] = await db.db
      .insert(workspaces)
      .values({ ownerId: u!.id, name: "R", slug: "r-ws" })
      .returning();
    await db.db.insert(webhooks).values({
      workspaceId: w!.id,
      url: "http://127.0.0.1:9/never",
      events: ["*"],
      secretEnc: encryptSecret("s", KEY),
    });

    const terms = buildTerms(dn, { amountRaw: 10n * USDC });
    const invoiceId = computeInvoiceId({
      coordinator: dn.manifest.lasna.coordinator.address as Address,
      merchant: terms.merchant,
      salt: terms.salt,
    });
    await db.db.insert(invoices).values({
      workspaceId: w!.id,
      publicId: "pub_reorg",
      onchainId: invoiceId,
      merchant: terms.merchant.toLowerCase(),
      salt: terms.salt,
      termsHash: computeTermsHash(invoiceId, terms, registryOf(dn.manifest)),
      amountRaw: terms.amount.toString(),
      expiresAt: new Date(Number(terms.expiresAt) * 1000),
      chainMask: 3,
      recipientBase: terms.baseRecipient.toLowerCase(),
      recipientUnichain: terms.unichainRecipient.toLowerCase(),
      metadataHash: terms.metadataHash,
      termsJson: {},
      reference: "R-1",
      title: "Reorg",
    });

    tx = new Transport(dn);
    await tx.start();
    await registerInvoice(dn, terms);
    await tx.settle();
    await worker.catchUp();
    expect(
      (await db.db.select().from(invoices).where(eq(invoices.onchainId, invoiceId)))[0]!.phase,
    ).toBe(InvoicePhase.Open);

    const snap = await dn.snapshot();

    // Settle on Base and let the worker index it.
    const inv = await getInvoice(dn, invoiceId);
    await approveAndDeposit(
      dn,
      BASE_SEPOLIA_ID,
      dn.accounts.payerA,
      invoiceId,
      inv.termsHash,
      10n * USDC,
    );
    await tx.settle();
    await worker.catchUp();
    expect(
      (await db.db.select().from(invoices).where(eq(invoices.onchainId, invoiceId)))[0]!.phase,
    ).toBe(InvoicePhase.Committed);
    const settled1 = await db.db.select().from(outbox).where(eq(outbox.type, "invoice.settled"));
    expect(settled1).toHaveLength(1);

    // The chains reorg back to before the deposit and continue with different blocks.
    await tx.stop();
    await dn.revert(snap);
    await worker.catchUp();

    const row = (await db.db.select().from(invoices).where(eq(invoices.onchainId, invoiceId)))[0]!;
    expect(row.phase, "projection returns to the canonical state").toBe(InvoicePhase.Open);
    expect(row.winnerDepositId).toBeNull();
    expect(
      await db.db.select().from(deposits).where(eq(deposits.invoiceOnchainId, invoiceId)),
    ).toHaveLength(0);
    // Orphaned events are retained as evidence, flagged non-canonical.
    const orphaned = await db.db.select().from(chainEvents).where(eq(chainEvents.canonical, false));
    expect(orphaned.length).toBeGreaterThan(0);
    expect(
      (await db.db.select().from(projectionConflicts).where(eq(projectionConflicts.type, "REORG")))
        .length,
    ).toBeGreaterThan(0);
    // A webhook already sent cannot be recalled, so a correction is emitted instead.
    const reviews = await db.db
      .select()
      .from(outbox)
      .where(eq(outbox.type, "invoice.settlement_review"));
    expect(reviews).toHaveLength(1);

    // The invoice can settle again on the new canonical chain, under a different winner and event id.
    tx = new Transport(dn);
    await tx.start();
    const inv2 = await getInvoice(dn, invoiceId);
    await approveAndDeposit(
      dn,
      UNICHAIN_SEPOLIA_ID,
      dn.accounts.payerB,
      invoiceId,
      inv2.termsHash,
      10n * USDC,
    );
    await tx.settle();
    await worker.catchUp();
    const after = (
      await db.db.select().from(invoices).where(eq(invoices.onchainId, invoiceId))
    )[0]!;
    expect(after.phase).toBe(InvoicePhase.Committed);
    expect(Number(after.acceptedChainId)).toBe(UNICHAIN_SEPOLIA_ID);
    const settledAll = await db.db.select().from(outbox).where(eq(outbox.type, "invoice.settled"));
    expect(settledAll).toHaveLength(2);
    expect(new Set(settledAll.map((s) => s.eventId)).size).toBe(2);
    // No second settlement ever exists in the current canonical projection.
    const current = await db.db
      .select()
      .from(deposits)
      .where(eq(deposits.invoiceOnchainId, invoiceId));
    expect(current.filter((d) => d.decision === 1)).toHaveLength(1);
  }, 120_000);
});
