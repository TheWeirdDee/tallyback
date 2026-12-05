import { describe, expect, it } from "vitest";
import { describeWalletError } from "./wallet-tx";

describe("describeWalletError", () => {
  it("treats a declined request as recoverable and says nothing was submitted", () => {
    const r = describeWalletError(
      Object.assign(new Error("User rejected the request."), { name: "UserRejectedRequestError" }),
    );
    expect(r).toEqual({
      message: "You declined the wallet request. No new transaction was submitted.",
      rejected: true,
      unknown: false,
    });
  });

  it("names the native token that is missing on the chain", () => {
    expect(describeWalletError(new Error("insufficient funds for gas"), 5318007).message).toBe(
      "You need lREACT for network fees on Reactive Lasna.",
    );
    expect(describeWalletError(new Error("insufficient funds for gas"), 84532).message).toBe(
      "You need ETH for network fees on Base Sepolia.",
    );
  });

  it("never claims a timed-out transaction failed", () => {
    const r = describeWalletError(new Error("Timed out while waiting for transaction"));
    expect(r.unknown).toBe(true);
    expect(r.message).toBe(
      "We cannot confirm this transaction yet. Check your wallet or explorer before trying again.",
    );
  });

  it("explains an unauthorized site (4100) instead of blaming the network switch", () => {
    const inner = Object.assign(
      new Error("The requested account and/or method has not been authorized by the user."),
      { code: 4100 },
    );
    const wrapped = Object.assign(new Error("Failed to switch chain"), { cause: inner });
    const r = describeWalletError(wrapped);
    expect(r.message).toContain("has not approved this site");
    expect(r.unknown).toBe(false);
  });

  it("falls back to a safe message for anything else", () => {
    const r = describeWalletError("weird");
    expect(r.unknown).toBe(true);
    expect(r.message).toContain("No new transaction was confirmed");
  });
});
