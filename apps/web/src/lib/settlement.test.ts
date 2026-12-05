import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evidenceRunSchema } from "@tallyback/shared";
import { raceOutcome, settledDeposits, uniqueTransactions } from "./settlement";

const load = (id: string) =>
  evidenceRunSchema.parse(
    JSON.parse(readFileSync(resolve(__dirname, `../../../../evidence/runs/${id}.json`), "utf8")),
  );

describe("race outcome from recorded events", () => {
  it("credits Unichain when Unichain's deposit won", () => {
    const r = load("competing-deposits-20261205T043313Z-712d");
    const o = raceOutcome(r)!;
    expect(o.winner.originChainId).toBe(1301);
    expect(o.winner.release!.chainId).toBe(1301);
    expect(o.winner.deposit!.txHash).toBe(
      "0x878f8a4529dc95a6555207ffb18c8893a19a367a31e64f902156dd004307030c",
    );
    expect(o.loser.originChainId).toBe(84532);
    expect(o.loser.refund!.chainId).toBe(84532);
    expect(o.loser.refundRaw).toBe(3_000_000n);
    expect(o.loser.deposit!.txHash).toBe(
      "0x841105628fcc46624bf5d5d5b8d232eebe0d96b677333e0a73908ea3cf676e7c",
    );
  });

  it("credits Base when Base's deposit won", () => {
    const r = load("competing-deposits-20261205T043011Z-c1fa");
    const o = raceOutcome(r)!;
    expect(o.winner.originChainId).toBe(84532);
    expect(o.winner.release!.chainId).toBe(84532);
    expect(o.loser.originChainId).toBe(1301);
    expect(o.loser.refund!.chainId).toBe(1301);
  });

  it("counts transactions, not trace entries", () => {
    const r = load("competing-deposits-20261205T043313Z-712d");
    expect(r.steps.length).toBe(33);
    expect(uniqueTransactions(r.steps)).toBe(20);
  });

  it("returns no race for a single payment", () => {
    const r = load("normal-base-20261205T043411Z-ebe1");
    expect(raceOutcome(r)).toBeNull();
    expect(settledDeposits(r).some((d) => d.releaseRaw > 0n && d.release)).toBe(true);
  });
});
