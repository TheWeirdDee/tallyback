import { describe, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, parseAbi, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createKeeper, DUE_MARGIN, JOBS_PER_CALL } from "../src/keeper";

const probeAbi = parseAbi([
  "function probe(address coordinator, uint16 maxJobs) returns (uint256)",
]);
const COORD = "0x3855457ec6E422aEFfc0F807D967428FF9Be1065" as Address;
const account = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const silent = { info: () => {}, warn: () => {} };

/** A fake Lasna node: probe gas per maxJobs, a balance, and receipts with a chosen gasUsed. */
function node(o: {
  cron?: boolean;
  probe: (maxJobs: number) => bigint;
  balance?: bigint;
  gasUsed?: bigint;
}) {
  const sendTransaction = vi.fn(async () => "0xabc" as const);
  const pub = {
    readContract: vi.fn(async () => o.cron ?? false),
    call: vi.fn(async ({ data }: { data: `0x${string}` }) => {
      const { args } = decodeFunctionData({ abi: probeAbi, data });
      return { data: encodeAbiParameters([{ type: "uint256" }], [o.probe(Number(args[1]))]) };
    }),
    getBalance: vi.fn(async () => o.balance ?? 10n ** 18n),
    estimateFeesPerGas: vi.fn(async () => ({
      maxFeePerGas: 132_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
    })),
    waitForTransactionReceipt: vi.fn(async () => ({
      status: "success",
      gasUsed: o.gasUsed ?? 200_000n,
    })),
  };
  const keeper = createKeeper({
    pub: pub as never,
    wallet: { sendTransaction, chain: undefined } as never,
    account,
    coordinator: COORD,
    maxTxPerHour: 3,
    minBalanceWei: 5n * 10n ** 16n,
    log: silent,
  });
  return { keeper, pub, sendTransaction };
}

const BASE = 11_626n;

describe("keeper", () => {
  it("stays idle, and sends nothing, when processDue would only peek the queues", async () => {
    const { keeper, sendTransaction } = node({
      probe: (n) => (n === 0 ? BASE : BASE + 35_000n),
    });
    expect(await keeper.tick()).toBe("idle");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("sends processDue with the reserve on top of the probed gas when work is due", async () => {
    const { keeper, sendTransaction } = node({
      probe: (n) => (n === 0 ? BASE : 188_040n),
    });
    expect(await keeper.tick()).toBe("sent");
    const tx = (sendTransaction.mock.calls[0] as unknown as [{ gas: bigint; to: Address }])[0];
    expect(tx.to).toBe(COORD);
    expect(tx.gas).toBe((188_040n * 12n) / 10n + 350_000n + 100_000n);
    expect(keeper.status.lastTx).toBe("0xabc");
    expect(BASE + DUE_MARGIN).toBeLessThan(97_530n); // one real job measured on Lasna
    expect(JOBS_PER_CALL).toBe(8);
  });

  it("does nothing while cron is on", async () => {
    const { keeper, pub } = node({ cron: true, probe: () => 500_000n });
    expect(await keeper.tick()).toBe("cron");
    expect(pub.call).not.toHaveBeenCalled();
  });

  it("refuses to send below the balance floor", async () => {
    const { keeper, sendTransaction } = node({
      balance: 10n ** 16n,
      probe: (n) => (n ? 200_000n : BASE),
    });
    expect(await keeper.tick()).toBe("low-balance");
    expect(sendTransaction).not.toHaveBeenCalled();
  });

  it("takes fewer jobs per call when the wallet cannot cover the full batch", async () => {
    // 8 jobs probe at 1.02M gas (needs about 0.22 lREACT available); 1 job at 312k (about 0.11).
    const { keeper, sendTransaction } = node({
      balance: 148_799_920_000_000_000n,
      probe: (n) => (n === 0 ? BASE : n === 1 ? 312_019n : n === 2 ? 700_000n : 1_021_426n),
      gasUsed: 300_000n,
    });
    expect(await keeper.tick()).toBe("sent");
    const tx = (sendTransaction.mock.calls[0] as unknown as [{ data: `0x${string}` }])[0];
    expect(tx.data.endsWith("1".padStart(64, "0"))).toBe(true);
  });

  it("caps transactions per hour", async () => {
    const { keeper, sendTransaction } = node({ probe: (n) => (n ? 200_000n : BASE) });
    for (let i = 0; i < 3; i++) expect(await keeper.tick()).toBe("sent");
    expect(await keeper.tick()).toBe("rate-limited");
    expect(sendTransaction).toHaveBeenCalledTimes(3);
  });

  it("stops draining when a sent call did far less work than probed", async () => {
    const { keeper } = node({ probe: (n) => (n ? 200_000n : BASE), gasUsed: 27_118n });
    expect(await keeper.tick()).toBe("failed");
    expect(keeper.status.lastError).toMatch(/used 27118 gas, probed 200000/);
  });
});
