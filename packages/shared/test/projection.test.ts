import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import {
  BASE_SEPOLIA_ID,
  InvoicePhase,
  LASNA_ID,
  OpKind,
  OpState,
  UNICHAIN_SEPOLIA_ID,
  reduceInvoice,
  type ChainEvent,
} from "../src";

const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const addr = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const INV = h(0xa1);
const COORD = addr(0xc0);
const ESC_B = addr(0xe1);
const ESC_U = addr(0xe2);
const T0 = new Date("2026-12-01T00:00:00Z");

let counter = 0;
function ev(
  chainId: number,
  name: string,
  args: Record<string, string | number | boolean>,
  over: Partial<ChainEvent> = {},
): ChainEvent {
  counter++;
  const stream = chainId === LASNA_ID ? "coordinator" : "escrow";
  return {
    chainId,
    blockNumber: BigInt(counter),
    blockTimestamp: new Date(T0.getTime() + counter * 1000),
    blockHash: h(1000 + counter),
    txHash: h(2000 + counter),
    logIndex: 0,
    contract: stream === "coordinator" ? COORD : chainId === BASE_SEPOLIA_ID ? ESC_B : ESC_U,
    stream,
    name,
    args,
    finality: "included",
    ...over,
  };
}

const DEP_A = h(0xd1);
const DEP_B = h(0xd2);
const OP_PREP_B = h(0x11);
const OP_OPEN_B = h(0x12);
const OP_REL = h(0x21);
const OP_REF_EXCESS = h(0x22);
const OP_REF_LOSER = h(0x23);
const ZERO = h(0);

function activation(): ChainEvent[] {
  return [
    ev(LASNA_ID, "InvoiceRegistered", {
      invoiceId: INV,
      merchant: addr(0xaa),
      termsHash: h(0x77),
      amount: "10000000",
      expiresAt: "1900000000",
      chainMask: 1,
    }),
    ev(LASNA_ID, "InvoicePhaseChanged", {
      invoiceId: INV,
      phase: InvoicePhase.Preparing,
      version: 1,
    }),
    ev(LASNA_ID, "OperationCreated", {
      opId: OP_PREP_B,
      invoiceId: INV,
      kind: OpKind.Prepare,
      destinationChain: String(BASE_SEPOLIA_ID),
      subjectId: INV,
      payloadHash: h(0x91),
      version: "1",
    }),
    ev(LASNA_ID, "OperationRequested", { opId: OP_PREP_B, attempt: 1, requestedAt: "1" }),
    ev(BASE_SEPOLIA_ID, "OperationApplied", {
      opId: OP_PREP_B,
      invoiceId: INV,
      kind: OpKind.Prepare,
      subjectId: INV,
      payloadHash: h(0x91),
      result: 1,
      amount: "10000000",
      recipient: addr(0xbb),
    }),
    ev(LASNA_ID, "OperationAcknowledged", { opId: OP_PREP_B, result: 1 }),
    ev(LASNA_ID, "InvoicePhaseChanged", { invoiceId: INV, phase: InvoicePhase.Open, version: 2 }),
    ev(LASNA_ID, "OperationCreated", {
      opId: OP_OPEN_B,
      invoiceId: INV,
      kind: OpKind.Open,
      destinationChain: String(BASE_SEPOLIA_ID),
      subjectId: INV,
      payloadHash: h(0x92),
      version: "2",
    }),
    ev(BASE_SEPOLIA_ID, "OperationApplied", {
      opId: OP_OPEN_B,
      invoiceId: INV,
      kind: OpKind.Open,
      subjectId: INV,
      payloadHash: h(0x92),
      result: 1,
      amount: "0",
      recipient: addr(0),
    }),
    ev(LASNA_ID, "OperationAcknowledged", { opId: OP_OPEN_B, result: 1 }),
  ];
}

function winnerWithExcess(): ChainEvent[] {
  return [
    ev(BASE_SEPOLIA_ID, "DepositReceived", {
      invoiceId: INV,
      depositId: DEP_A,
      payer: addr(0x01),
      termsHash: h(0x77),
      amount: "25000000",
      depositedAt: "1800000100",
    }),
    ev(LASNA_ID, "DepositDecided", {
      invoiceId: INV,
      depositId: DEP_A,
      originChainId: String(BASE_SEPOLIA_ID),
      decision: 1,
      reason: 1,
      releaseAmount: "10000000",
      refundAmount: "15000000",
      releaseOpId: OP_REL,
      refundOpId: OP_REF_EXCESS,
      originTxHash: h(5),
      originLogIndex: "0",
    }),
    ev(LASNA_ID, "InvoicePhaseChanged", {
      invoiceId: INV,
      phase: InvoicePhase.Committed,
      version: 3,
    }),
    ev(LASNA_ID, "OperationCreated", {
      opId: OP_REL,
      invoiceId: INV,
      kind: OpKind.Release,
      destinationChain: String(BASE_SEPOLIA_ID),
      subjectId: DEP_A,
      payloadHash: h(0x93),
      version: "1",
    }),
    ev(LASNA_ID, "OperationCreated", {
      opId: OP_REF_EXCESS,
      invoiceId: INV,
      kind: OpKind.Refund,
      destinationChain: String(BASE_SEPOLIA_ID),
      subjectId: DEP_A,
      payloadHash: h(0x94),
      version: "1",
    }),
    ev(LASNA_ID, "OperationRequested", { opId: OP_REL, attempt: 1, requestedAt: "5" }),
    ev(LASNA_ID, "OperationRequested", { opId: OP_REF_EXCESS, attempt: 1, requestedAt: "5" }),
  ];
}

const appliedRelease = () =>
  ev(BASE_SEPOLIA_ID, "OperationApplied", {
    opId: OP_REL,
    invoiceId: INV,
    kind: OpKind.Release,
    subjectId: DEP_A,
    payloadHash: h(0x93),
    result: 1,
    amount: "10000000",
    recipient: addr(0xbb),
  });
const appliedExcess = () =>
  ev(BASE_SEPOLIA_ID, "OperationApplied", {
    opId: OP_REF_EXCESS,
    invoiceId: INV,
    kind: OpKind.Refund,
    subjectId: DEP_A,
    payloadHash: h(0x94),
    result: 1,
    amount: "15000000",
    recipient: addr(0x01),
  });

describe("reduceInvoice", () => {
  it("derives activation from acknowledged operations only", () => {
    const p = reduceInvoice(INV, activation());
    expect(p.registered).toBe(true);
    expect(p.phase).toBe(InvoicePhase.Open);
    expect(p.prepareAckMask).toBe(1);
    expect(p.openAckMask).toBe(1);
    expect(p.amountRaw).toBe(10_000_000n);
  });

  it("does not count an unacknowledged open operation", () => {
    const evs = activation().filter(
      (e) => !(e.name === "OperationAcknowledged" && e.args.opId === OP_OPEN_B),
    );
    expect(reduceInvoice(INV, evs).openAckMask).toBe(0);
  });

  it("reports SETTLED_EXCESS_PENDING until the excess is returned, then SETTLED", () => {
    const base = [...activation(), ...winnerWithExcess()];
    let p = reduceInvoice(INV, base);
    expect(p.winnerDepositId).toBe(DEP_A);
    expect(p.acceptedChainId).toBe(BASE_SEPOLIA_ID);
    expect(p.deposits[0]!.status).toBe("ACCEPTED_SETTLING");

    p = reduceInvoice(INV, [...base, appliedRelease()]);
    expect(p.deposits[0]!.status).toBe("SETTLED_EXCESS_PENDING");
    expect(p.deposits[0]!.releasedConfirmedRaw).toBe(10_000_000n);

    p = reduceInvoice(INV, [...base, appliedRelease(), appliedExcess()]);
    expect(p.deposits[0]!.status).toBe("SETTLED");
    expect(p.deposits[0]!.refundedConfirmedRaw).toBe(15_000_000n);
  });

  it("counts a re-emitted OperationApplied once", () => {
    const base = [...activation(), ...winnerWithExcess()];
    const rel = appliedRelease();
    const replay = {
      ...rel,
      blockNumber: rel.blockNumber + 100n,
      txHash: h(9999),
      blockHash: h(9998),
    };
    const p = reduceInvoice(INV, [...base, rel, replay]);
    expect(p.deposits[0]!.releasedConfirmedRaw).toBe(10_000_000n);
  });

  it("is independent of input order", () => {
    const evs = [...activation(), ...winnerWithExcess(), appliedRelease(), appliedExcess()];
    const a = reduceInvoice(INV, evs);
    const b = reduceInvoice(INV, [...evs].reverse());
    const shuffled = [...evs].sort((x, y) => (x.txHash < y.txHash ? 1 : -1));
    const c = reduceInvoice(INV, shuffled);
    const strip = (x: typeof a) =>
      JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(strip(b)).toBe(strip(a));
    expect(strip(c)).toBe(strip(a));
  });

  it("refunds a losing deposit on its own chain and keeps one winner", () => {
    const loserDeposit = ev(UNICHAIN_SEPOLIA_ID, "DepositReceived", {
      invoiceId: INV,
      depositId: DEP_B,
      payer: addr(0x02),
      termsHash: h(0x77),
      amount: "10000000",
      depositedAt: "1800000101",
    });
    const decided = ev(LASNA_ID, "DepositDecided", {
      invoiceId: INV,
      depositId: DEP_B,
      originChainId: String(UNICHAIN_SEPOLIA_ID),
      decision: 2,
      reason: 2,
      releaseAmount: "0",
      refundAmount: "10000000",
      releaseOpId: ZERO,
      refundOpId: OP_REF_LOSER,
      originTxHash: h(6),
      originLogIndex: "0",
    });
    const created = ev(LASNA_ID, "OperationCreated", {
      opId: OP_REF_LOSER,
      invoiceId: INV,
      kind: OpKind.Refund,
      destinationChain: String(UNICHAIN_SEPOLIA_ID),
      subjectId: DEP_B,
      payloadHash: h(0x95),
      version: "1",
    });
    const refunded = ev(UNICHAIN_SEPOLIA_ID, "OperationApplied", {
      opId: OP_REF_LOSER,
      invoiceId: INV,
      kind: OpKind.Refund,
      subjectId: DEP_B,
      payloadHash: h(0x95),
      result: 1,
      amount: "10000000",
      recipient: addr(0x02),
    });
    const p = reduceInvoice(INV, [
      ...activation(),
      ...winnerWithExcess(),
      appliedRelease(),
      appliedExcess(),
      loserDeposit,
      decided,
      created,
      refunded,
    ]);
    const loser = p.deposits.find((d) => d.depositId === DEP_B)!;
    expect(loser.status).toBe("REFUNDED");
    expect(loser.chainId).toBe(UNICHAIN_SEPOLIA_ID);
    expect(p.winnerDepositId).toBe(DEP_A);
    expect(p.deposits.filter((d) => d.decision === 1)).toHaveLength(1);
  });

  it("marks a deposit DELIVERY_FAILED when the release needs attention", () => {
    const base = [...activation(), ...winnerWithExcess()];
    // The coordinator emits this after the automated request budget is spent, i.e. after the requests.
    const needs = ev(LASNA_ID, "OperationNeedsAttention", { opId: OP_REL, attempts: 6 });
    const p = reduceInvoice(INV, [...base, needs]);
    expect(p.deposits[0]!.status).toBe("DELIVERY_FAILED");
    expect(p.ops.find((o) => o.opId === OP_REL)!.state).toBe(OpState.NeedsAttention);
  });

  it("does not leak state between invocations", () => {
    reduceInvoice(INV, [...activation(), ...winnerWithExcess()]);
    const empty = reduceInvoice(h(0xff), []);
    expect(empty.deposits).toHaveLength(0);
    expect(empty.registered).toBe(false);
  });

  it("builds a timeline of real events with provenance", () => {
    const p = reduceInvoice(INV, [...activation(), ...winnerWithExcess(), appliedRelease()]);
    const kinds = p.timeline.map((t) => t.kind);
    expect(kinds).toContain("registered");
    expect(kinds).toContain("deposit");
    expect(kinds).toContain("decision");
    expect(kinds).toContain("release");
    for (const t of p.timeline) {
      expect(t.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(t.blockNumber).toBeGreaterThan(0n);
    }
  });
});
