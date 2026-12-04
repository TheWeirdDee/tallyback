import { describe, expect, it } from "vitest";
import { evaluateHealth } from "../src/routes/public";

const now = new Date("2026-12-02T12:00:00Z");
const fresh = new Date(now.getTime() - 5_000);
const def = { id: 1301, name: "Unichain Sepolia" };

const escrow = (over: Record<string, unknown> = {}) => ({
  ok: true,
  at: fresh,
  data: {
    contract: "0xabc",
    headBlock: "100",
    headAgeSeconds: 2,
    rpcLatencyMs: 40,
    nativeBalanceWei: (10n ** 18n).toString(),
    reservesWei: "0",
    debtWei: "0",
    gasPriceWei: (10n ** 9n).toString(),
    coeffPer1000: "1100",
    extraGas: "80000",
    escrow: { totalLiabilityRaw: "0", tokenBalanceRaw: "0", intakePaused: false },
    ...over,
  },
});

describe("health evaluation never shows green without evidence", () => {
  it("does not report healthy when debt or funding runway cannot be checked", () => {
    expect(evaluateHealth(def, escrow({ debtWei: null }), now).status).toBe("unknown");
    expect(evaluateHealth(def, escrow({ gasPriceWei: null }), now).status).toBe("unknown");
    expect(evaluateHealth(def, escrow({ debtWei: "1", gasPriceWei: null }), now).status).toBe(
      "critical",
    );
  });
  it("is unknown without a sample, with a stale sample, or when the chain was unreachable", () => {
    expect(evaluateHealth(def, null, now).status).toBe("unknown");
    expect(
      evaluateHealth(def, { ...escrow(), at: new Date(now.getTime() - 600_000) }, now).status,
    ).toBe("unknown");
    expect(
      evaluateHealth(def, { ok: false, at: fresh, data: { error: "timeout" } }, now).status,
    ).toBe("unknown");
  });

  it("is healthy with ample funds, no debt and fresh blocks", () => {
    const r = evaluateHealth(def, escrow(), now);
    expect(r.status).toBe("healthy");
    expect(r.estimatedOperations).toBeGreaterThan(10);
  });

  it("is critical when any debt is outstanding", () => {
    const r = evaluateHealth(def, escrow({ debtWei: "1" }), now);
    expect(r.status).toBe("critical");
    expect(r.reasons.join(" ")).toContain("Debt is outstanding");
  });

  it("warns below 10 estimated operations and is critical below 3", () => {
    const perOp = (10n ** 9n * 1100n * (350_000n + 80_000n)) / 1000n;
    expect(
      evaluateHealth(def, escrow({ nativeBalanceWei: (perOp * 5n).toString() }), now).status,
    ).toBe("degraded");
    expect(
      evaluateHealth(def, escrow({ nativeBalanceWei: (perOp * 2n).toString() }), now).status,
    ).toBe("critical");
    expect(
      evaluateHealth(def, escrow({ nativeBalanceWei: (perOp * 50n).toString() }), now).status,
    ).toBe("healthy");
  });

  it("flags paused intake, liabilities above the token balance and a stale head", () => {
    expect(
      evaluateHealth(
        def,
        escrow({ escrow: { totalLiabilityRaw: "0", tokenBalanceRaw: "0", intakePaused: true } }),
        now,
      ).status,
    ).toBe("degraded");
    expect(
      evaluateHealth(
        def,
        escrow({ escrow: { totalLiabilityRaw: "5", tokenBalanceRaw: "4", intakePaused: false } }),
        now,
      ).status,
    ).toBe("critical");
    expect(evaluateHealth(def, escrow({ headAgeSeconds: 900 }), now).status).toBe("degraded");
  });

  it("notes when cron is off without marking the coordinator degraded", () => {
    const r = evaluateHealth(
      { id: 5318007, name: "Lasna" },
      escrow({
        escrow: undefined,
        coordinator: {
          activeInvoices: 0,
          intakePaused: false,
          incidentFlagged: false,
          cronEnabled: false,
          lastCronAt: Math.floor(now.getTime() / 1000) - 86_400,
          subscriptions: "confirmed",
        },
      }),
      now,
    );
    expect(r.status).toBe("healthy");
    expect(r.reasons.join(" ")).toContain("Cron wakeups are off");
  });

  it("explains the keeper when cron is off, and degrades when the keeper runs low", () => {
    const lasna = (keeperBalanceWei: string | null) =>
      evaluateHealth(
        { id: 5318007, name: "Lasna" },
        escrow({
          escrow: undefined,
          coordinator: {
            activeInvoices: 0,
            intakePaused: false,
            incidentFlagged: false,
            cronEnabled: false,
            lastCronAt: 0,
            subscriptions: "confirmed",
            keeperAddress: "0xe89169cD09a956407efc71B4E92E425D0Ef04A59",
            keeperBalanceWei,
          },
        }),
        now,
      );
    const funded = lasna("400000000000000000");
    expect(funded.status).toBe("healthy");
    expect(funded.reasons.join(" ")).toContain("a keeper wallet calls processDue");
    expect(funded.reasons.join(" ")).not.toContain("when someone calls processDue");
    const low = lasna("10000000000000000");
    expect(low.status).toBe("degraded");
    expect(low.reasons.join(" ")).toContain("less than 0.05 lREACT");
    expect(lasna(null).status).toBe("unknown");
  });

  it("treats missing subscriptions as critical and unconfirmed ones as unknown", () => {
    const coord = (subscriptions: string, extra: Record<string, unknown> = {}) => ({
      ...escrow({
        escrow: undefined,
        coordinator: {
          activeInvoices: 0,
          intakePaused: false,
          incidentFlagged: false,
          cronEnabled: true,
          lastCronAt: Math.floor(now.getTime() / 1000) - 30,
          subscriptions,
          ...extra,
        },
      }),
    });
    expect(evaluateHealth({ id: 5318007, name: "Lasna" }, coord("missing"), now).status).toBe(
      "critical",
    );
    const unconfirmed = evaluateHealth({ id: 5318007, name: "Lasna" }, coord("unknown"), now);
    expect(unconfirmed.status).toBe("unknown");
    expect(unconfirmed.reasons.join(" ")).toContain("Subscriptions could not be confirmed");
    expect(
      evaluateHealth(
        { id: 5318007, name: "Lasna" },
        coord("confirmed", { incidentFlagged: true }),
        now,
      ).status,
    ).toBe("critical");
    expect(
      evaluateHealth(
        { id: 5318007, name: "Lasna" },
        coord("confirmed", { lastCronAt: Math.floor(now.getTime() / 1000) - 7200 }),
        now,
      ).status,
    ).toBe("degraded");
  });
});
