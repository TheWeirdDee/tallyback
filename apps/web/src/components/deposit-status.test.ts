import { describe, expect, it } from "vitest";
import { depositMessage, type PublicDeposit } from "./deposit-status";

const base: PublicDeposit = {
  depositId: "0x" + "1".repeat(64),
  chainId: 84532,
  chainName: "Base Sepolia",
  payer: "0x" + "2".repeat(40),
  amountRaw: "5000000",
  amountFormatted: "5.00 USDC",
  depositedAt: "2026-12-02T00:00:00.000Z",
  status: "ESCROWED",
  decision: "NONE",
  reason: "None",
  reasonLabel: "Waiting for Reactive to decide",
  releaseAmountRaw: "0",
  refundAmountRaw: "0",
  releasedConfirmedRaw: "0",
  refundedConfirmedRaw: "0",
  remainingEscrowRaw: "5000000",
  sourceTx: { hash: "0x" + "3".repeat(64), explorerUrl: "https://example.invalid" },
  decisionTx: null,
  releaseTx: null,
  refundTx: null,
  invoiceStatus: "OPEN",
  asOf: "2026-12-02T00:00:01.000Z",
};

describe("depositMessage", () => {
  it("uses the product copy for every status and never reports success early", () => {
    expect(depositMessage(base).text).toBe(
      "Deposit received in escrow. Waiting for Reactive to decide.",
    );
    expect(depositMessage({ ...base, status: "ACCEPTED_SETTLING" }).text).toBe(
      "Payment accepted by the coordinator. Waiting for funds to reach the merchant.",
    );
    expect(depositMessage({ ...base, status: "REFUND_AUTHORIZED" }).text).toBe(
      "Refund authorized. Waiting for funds to return to your wallet.",
    );
    expect(
      depositMessage({ ...base, status: "SETTLED_EXCESS_PENDING", refundAmountRaw: "2000000" })
        .text,
    ).toBe("Invoice paid. Your excess 2.00 USDC is awaiting return.");
    expect(depositMessage({ ...base, status: "DELIVERY_FAILED" }).tone).toBe("red");
    for (const s of [
      "ESCROWED",
      "ACCEPTED_SETTLING",
      "REFUND_AUTHORIZED",
      "SETTLED_EXCESS_PENDING",
      "DELIVERY_FAILED",
    ]) {
      expect(depositMessage({ ...base, status: s }).tone).not.toBe("green");
    }
  });

  it("reports confirmed amounts, not authorised ones, once funds have moved", () => {
    expect(
      depositMessage({
        ...base,
        status: "SETTLED",
        releaseAmountRaw: "5000000",
        releasedConfirmedRaw: "5000000",
      }).text,
    ).toBe("Payment settled. 5.00 USDC reached the merchant on Base Sepolia.");
    expect(
      depositMessage({
        ...base,
        status: "REFUNDED",
        refundAmountRaw: "5000000",
        refundedConfirmedRaw: "5000000",
      }).text,
    ).toBe("5.00 USDC returned to your original wallet on Base Sepolia.");
  });

  it("refuses to guess an unknown status", () => {
    const m = depositMessage({ ...base, status: "WHAT" });
    expect(m.text).toBe(
      "We cannot verify the current payment status. Do not pay again until you check the transaction.",
    );
    expect(m.tone).toBe("amber");
  });
});
