import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID, InvoicePhase, type Terms } from "@tallyback/shared";
import {
  Transport,
  approveAndDeposit,
  buildTerms,
  getInvoice,
  registerInvoice,
  startDevnet,
  usdcBalance,
  type Devnet,
} from "../src";

const USDC = 1_000_000n;
let dn: Devnet;
let tx: Transport;

beforeAll(async () => {
  dn = await startDevnet();
  tx = new Transport(dn);
  await tx.start();
  for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID]) {
    await dn.fundPayer(id, dn.accounts.payerA.address, 1_000n * USDC);
    await dn.fundPayer(id, dn.accounts.payerB.address, 1_000n * USDC);
  }
}, 60_000);

afterAll(async () => {
  await tx?.stop();
  await dn?.stop();
});

describe("dev harness drives the real contracts end to end", () => {
  it("activates, settles one deposit and refunds the competing one on its own chain", async () => {
    const terms: Terms = buildTerms(dn, { amountRaw: 10n * USDC });
    const { invoiceId } = await registerInvoice(dn, terms);
    await tx.settle();

    const inv = await getInvoice(dn, invoiceId);
    expect(inv.phase).toBe(InvoicePhase.Open);
    expect(inv.openAckMask).toBe(3);

    // Hold the observer so both deposits are escrowed before either is decided: a genuine race.
    tx.holdObserve = true;
    tx.holdDeliver = true;
    const before = await usdcBalance(dn, UNICHAIN_SEPOLIA_ID, dn.accounts.payerB.address);
    await approveAndDeposit(
      dn,
      BASE_SEPOLIA_ID,
      dn.accounts.payerA,
      invoiceId,
      inv.termsHash,
      10n * USDC,
    );
    await approveAndDeposit(
      dn,
      UNICHAIN_SEPOLIA_ID,
      dn.accounts.payerB,
      invoiceId,
      inv.termsHash,
      10n * USDC,
    );
    expect(await usdcBalance(dn, UNICHAIN_SEPOLIA_ID, dn.accounts.payerB.address)).toBe(
      before - 10n * USDC,
    );

    tx.holdObserve = false;
    tx.holdDeliver = false;
    await tx.settle();

    const after = await getInvoice(dn, invoiceId);
    expect(after.phase).toBe(InvoicePhase.Committed);
    // Merchant received the due amount exactly once, on exactly one chain.
    const mBase = await usdcBalance(dn, BASE_SEPOLIA_ID, terms.baseRecipient);
    const mUni = await usdcBalance(dn, UNICHAIN_SEPOLIA_ID, terms.unichainRecipient);
    expect(mBase + mUni).toBe(10n * USDC);
    // The payer on the other chain got everything back on that chain.
    const loserChain = mBase === 10n * USDC ? UNICHAIN_SEPOLIA_ID : BASE_SEPOLIA_ID;
    const loser = loserChain === UNICHAIN_SEPOLIA_ID ? dn.accounts.payerB : dn.accounts.payerA;
    expect(await usdcBalance(dn, loserChain, loser.address)).toBe(1_000n * USDC);
  }, 90_000);
});
