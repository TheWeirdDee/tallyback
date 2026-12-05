import type { EvidenceRun, EvidenceStep } from "@tallyback/shared";

/**
 * What a recorded run settled, rebuilt from its decoded events rather than from step labels or the
 * scenario name. Each origin deposit is joined to its Lasna decision by depositId, and the decision's
 * releaseOpId and refundOpId are joined to the OperationApplied events on the destination escrows. The
 * winning network therefore comes from the chain data, whichever network won the race.
 */
export interface SettledDeposit {
  depositId: string;
  originChainId: number;
  amountRaw: bigint;
  deposit: EvidenceStep | null;
  decision: EvidenceStep;
  releaseRaw: bigint;
  refundRaw: bigint;
  release: EvidenceStep | null;
  refund: EvidenceStep | null;
}

const ZERO = /^0x0+$/;
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const big = (v: unknown) => {
  try {
    return BigInt(str(v) || "0");
  } catch {
    return 0n;
  }
};

export function settledDeposits(run: Pick<EvidenceRun, "steps">): SettledDeposit[] {
  const ev = (name: string) => run.steps.filter((s) => s.event === name && s.fields);
  const deposits = ev("DepositReceived");
  const applied = ev("OperationApplied");
  const opStep = (opId: string) =>
    ZERO.test(opId)
      ? null
      : (applied.find((s) => str(s.fields!.opId).toLowerCase() === opId.toLowerCase()) ?? null);
  return ev("DepositDecided").map((decision) => {
    const f = decision.fields!;
    const depositId = str(f.depositId).toLowerCase();
    const deposit =
      deposits.find((s) => str(s.fields!.depositId).toLowerCase() === depositId) ?? null;
    return {
      depositId,
      originChainId: Number(str(f.originChainId)),
      amountRaw: deposit ? big(deposit.fields!.amount) : big(f.releaseAmount) + big(f.refundAmount),
      deposit,
      decision,
      releaseRaw: big(f.releaseAmount),
      refundRaw: big(f.refundAmount),
      release: opStep(str(f.releaseOpId)),
      refund: opStep(str(f.refundOpId)),
    };
  });
}

/** Trace entries are events; several can share a transaction. Count distinct chain and hash pairs. */
export function uniqueTransactions(steps: { chainId: number; txHash: string }[]): number {
  return new Set(steps.map((s) => `${s.chainId}:${s.txHash.toLowerCase()}`)).size;
}

/** A race summary needs one deposit released and another refunded, each with its callback receipt. */
export function raceOutcome(run: Pick<EvidenceRun, "steps">) {
  const all = settledDeposits(run);
  const winner = all.find((d) => d.releaseRaw > 0n && d.release && d.deposit);
  const loser = all.find(
    (d) => d !== winner && d.refundRaw > 0n && d.releaseRaw === 0n && d.refund && d.deposit,
  );
  return winner && loser ? { winner, loser } : null;
}
