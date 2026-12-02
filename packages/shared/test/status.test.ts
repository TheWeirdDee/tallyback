import { describe, expect, it } from "vitest";
import { depositDisplayStatus, invoiceDisplayStatus, isPayable, InvoicePhase } from "../src";

const base = {
  chainMask: 3,
  openAckMask: 3,
  expiresAt: 2_000n,
  nowSeconds: 1_000n,
  releaseApplied: false,
  releasePending: false,
  refundsPending: 0,
};

describe("invoice display status derives only from chain facts", () => {
  it("is ACTIVATING until every selected escrow acknowledged OPEN", () => {
    expect(invoiceDisplayStatus({ ...base, phase: InvoicePhase.Preparing })).toBe("ACTIVATING");
    expect(invoiceDisplayStatus({ ...base, phase: InvoicePhase.Open, openAckMask: 1 })).toBe(
      "ACTIVATING",
    );
    expect(invoiceDisplayStatus({ ...base, phase: InvoicePhase.Open })).toBe("OPEN");
  });
  it("is SETTLING until a release is confirmed, then PAID", () => {
    expect(invoiceDisplayStatus({ ...base, phase: InvoicePhase.Committed })).toBe("SETTLING");
    expect(
      invoiceDisplayStatus({ ...base, phase: InvoicePhase.Committed, releaseApplied: true }),
    ).toBe("PAID");
  });
  it("only offers the link when fully open and not expired", () => {
    expect(isPayable({ ...base, phase: InvoicePhase.Open })).toBe(true);
    expect(isPayable({ ...base, phase: InvoicePhase.Open, openAckMask: 2 })).toBe(false);
    expect(isPayable({ ...base, phase: InvoicePhase.Open, nowSeconds: 2_000n })).toBe(false);
    expect(isPayable({ ...base, phase: InvoicePhase.Committed })).toBe(false);
  });
});

describe("deposit display status", () => {
  const d = {
    decided: true,
    decision: 1,
    reason: 1,
    releaseApplied: false,
    refundApplied: false,
    refundAmountRaw: 0n,
    needsAttention: false,
  };
  it("never reports success before the transfer is confirmed", () => {
    expect(depositDisplayStatus({ ...d, decided: false })).toBe("ESCROWED");
    expect(depositDisplayStatus(d)).toBe("ACCEPTED_SETTLING");
    expect(depositDisplayStatus({ ...d, releaseApplied: true })).toBe("SETTLED");
    expect(
      depositDisplayStatus({
        ...d,
        releaseApplied: true,
        refundAmountRaw: 5n,
        refundApplied: false,
      }),
    ).toBe("SETTLED_EXCESS_PENDING");
    expect(depositDisplayStatus({ ...d, decision: 2, reason: 2 })).toBe("REFUND_AUTHORIZED");
    expect(depositDisplayStatus({ ...d, decision: 2, reason: 2, refundApplied: true })).toBe(
      "REFUNDED",
    );
    expect(depositDisplayStatus({ ...d, needsAttention: true })).toBe("DELIVERY_FAILED");
  });
});
