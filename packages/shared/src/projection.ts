import type { Address, Hex } from "viem";
import { PAYMENT_CHAINS } from "./chains";
import { InvoicePhase, OpKind, OpState, RESULT_APPLIED } from "./protocol";
import { depositDisplayStatus, type DepositDisplayStatus } from "./status";
import type { DecodedValue } from "./events";

export type Finality = "included" | "safe" | "finalized";

/** A canonical chain event as stored in `chain_events`. */
export interface ChainEvent {
  chainId: number;
  blockNumber: bigint;
  blockTimestamp: Date;
  blockHash: Hex;
  txHash: Hex;
  logIndex: number;
  contract: Address;
  stream: "coordinator" | "escrow";
  name: string;
  args: Record<string, DecodedValue>;
  finality: Finality;
  firstObservedAt?: Date;
}

export interface EventRef {
  chainId: number;
  txHash: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  blockTimestamp: Date;
  finality: Finality;
}

export interface OpProjection {
  opId: Hex;
  invoiceId: Hex | null;
  kind: number;
  destinationChainId: number;
  subjectId: Hex;
  payloadHash: Hex;
  version: bigint;
  state: number;
  attempts: number;
  createdTx: Hex;
  createdAtChain: Date;
  /** Latest request attempts as recorded by the coordinator (rejections included). */
  requests: { attempt: number; ok: boolean; errorHash?: Hex; ref: EventRef }[];
  appliedResult: number | null;
  applied: EventRef | null;
  appliedAmountRaw: bigint | null;
  appliedRecipient: Address | null;
  ackedTx: Hex | null;
}

export interface DepositProjection {
  depositId: Hex;
  invoiceId: Hex;
  chainId: number;
  escrow: Address;
  payer: Address;
  receivedRaw: bigint;
  /** Origin chain block.timestamp carried in the event, in seconds. */
  depositedAtSeconds: bigint;
  source: EventRef;
  decided: boolean;
  decision: number;
  reason: number;
  decisionRef: EventRef | null;
  releaseAmountRaw: bigint;
  refundAmountRaw: bigint;
  releaseOpId: Hex | null;
  refundOpId: Hex | null;
  releasedConfirmedRaw: bigint;
  refundedConfirmedRaw: bigint;
  releaseRef: EventRef | null;
  refundRef: EventRef | null;
  needsAttention: boolean;
  status: DepositDisplayStatus;
}

export interface TimelineItem {
  at: Date;
  kind: string;
  chainId: number;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
  finality: Finality;
  label: string;
  refId?: Hex;
}

export interface InvoiceProjection {
  invoiceId: Hex;
  registered: boolean;
  registration: EventRef | null;
  merchant: Address | null;
  termsHash: Hex | null;
  amountRaw: bigint | null;
  expiresAtSeconds: bigint | null;
  chainMask: number;
  phase: number;
  version: number;
  prepareAckMask: number;
  openAckMask: number;
  winnerDepositId: Hex | null;
  acceptedChainId: number | null;
  /** Local escrow phase per payment chain, from LocalPhaseChanged. */
  localPhase: Record<number, number>;
  deposits: DepositProjection[];
  ops: OpProjection[];
  timeline: TimelineItem[];
}

const ref = (e: ChainEvent): EventRef => ({
  chainId: e.chainId,
  txHash: e.txHash,
  blockNumber: e.blockNumber,
  blockHash: e.blockHash,
  logIndex: e.logIndex,
  blockTimestamp: e.blockTimestamp,
  finality: e.finality,
});

const big = (v: DecodedValue | undefined): bigint => (v === undefined ? 0n : BigInt(v as string));
const str = (v: DecodedValue | undefined): string => String(v ?? "");

function chainIndex(chainId: number): number {
  return PAYMENT_CHAINS.find((c) => c.id === chainId)?.index ?? 0;
}

/** Orders events deterministically: per chain by block and log index, Lasna decisions before others. */
export function sortEvents(events: ChainEvent[]): ChainEvent[] {
  return [...events].sort((a, b) => {
    if (a.chainId !== b.chainId) return a.chainId - b.chainId;
    if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
    return a.logIndex - b.logIndex;
  });
}

/**
 * Rebuilds the projection of one invoice from its canonical events. Pure and idempotent: replaying the
 * same events always yields the same result, duplicate events (re-emission, replays) never double count,
 * and nothing depends on client input or wall-clock time.
 */
export function reduceInvoice(invoiceId: Hex, rawEvents: ChainEvent[]): InvoiceProjection {
  const events = sortEvents(rawEvents);
  const p: InvoiceProjection = {
    invoiceId,
    registered: false,
    registration: null,
    merchant: null,
    termsHash: null,
    amountRaw: null,
    expiresAtSeconds: null,
    chainMask: 0,
    phase: InvoicePhase.None,
    version: 0,
    prepareAckMask: 0,
    openAckMask: 0,
    winnerDepositId: null,
    acceptedChainId: null,
    localPhase: {},
    deposits: [],
    ops: [],
    timeline: [],
  };
  const deps = new Map<Hex, DepositProjection>();
  const ops = new Map<Hex, OpProjection>();
  const appliedSeen = new Set<Hex>();
  const pendingDecisions = new Map<
    Hex,
    {
      decided: true;
      decision: number;
      reason: number;
      decisionRef: EventRef;
      releaseAmountRaw: bigint;
      refundAmountRaw: bigint;
      releaseOpId: Hex | null;
      refundOpId: Hex | null;
      chainId: number;
    }
  >();

  const tl = (e: ChainEvent, kind: string, label: string, refId?: Hex) =>
    p.timeline.push({
      at: e.blockTimestamp,
      kind,
      chainId: e.chainId,
      txHash: e.txHash,
      blockNumber: e.blockNumber,
      logIndex: e.logIndex,
      finality: e.finality,
      label,
      refId,
    });

  // Processing passes make the result independent of cross-stream arrival order: registration and
  // operation creation first, then deposits, then the remaining coordinator events, then escrow results.
  const priority = (x: ChainEvent): number => {
    if (x.stream === "coordinator") {
      return x.name === "InvoiceRegistered" || x.name === "OperationCreated" ? 0 : 2;
    }
    return x.name === "DepositReceived" ? 1 : 3;
  };
  const ordered = [...events].sort((x, y) => priority(x) - priority(y));
  for (const e of ordered) {
    const a = e.args;
    if (e.stream === "coordinator") {
      switch (e.name) {
        case "InvoiceRegistered":
          if (!p.registered) {
            p.registered = true;
            p.registration = ref(e);
            p.merchant = str(a.merchant) as Address;
            p.termsHash = str(a.termsHash) as Hex;
            p.amountRaw = big(a.amount);
            p.expiresAtSeconds = big(a.expiresAt);
            p.chainMask = Number(a.chainMask);
            tl(e, "registered", "Invoice registered on Reactive Lasna");
          }
          break;
        case "InvoicePhaseChanged": {
          const phase = Number(a.phase);
          const version = Number(a.version);
          p.phase = phase;
          p.version = version;
          tl(e, "phase", `Invoice phase ${phase}`);
          break;
        }
        case "DepositDecided": {
          const id = str(a.depositId) as Hex;
          const d = deps.get(id);
          const decision = Number(a.decision);
          const reason = Number(a.reason);
          const release = big(a.releaseAmount);
          const refund = big(a.refundAmount);
          const relOp = str(a.releaseOpId) as Hex;
          const refOp = str(a.refundOpId) as Hex;
          const zero = /^0x0{64}$/;
          const dec = {
            decided: true as const,
            decision,
            reason,
            decisionRef: ref(e),
            releaseAmountRaw: release,
            refundAmountRaw: refund,
            releaseOpId: zero.test(relOp) ? null : relOp,
            refundOpId: zero.test(refOp) ? null : refOp,
          };
          if (d) {
            if (!d.decided) Object.assign(d, dec);
          } else {
            // Decision observed before the deposit event was ingested; keep it until the deposit arrives.
            pendingDecisions.set(id, { ...dec, chainId: Number(a.originChainId) });
          }
          if (decision === 1) {
            p.winnerDepositId = id;
            p.acceptedChainId = Number(a.originChainId);
          }
          tl(
            e,
            "decision",
            decision === 1
              ? "Reactive accepted this deposit"
              : "Reactive decided to refund a deposit",
            id,
          );
          break;
        }
        case "OperationCreated": {
          const opId = str(a.opId) as Hex;
          if (!ops.has(opId)) {
            const kind = Number(a.kind);
            const subject = str(a.subjectId) as Hex;
            ops.set(opId, {
              opId,
              invoiceId: invoiceId,
              kind,
              destinationChainId: Number(a.destinationChain),
              subjectId: subject,
              payloadHash: str(a.payloadHash) as Hex,
              version: big(a.version),
              state: OpState.Queued,
              attempts: 0,
              createdTx: e.txHash,
              createdAtChain: e.blockTimestamp,
              requests: [],
              appliedResult: null,
              applied: null,
              appliedAmountRaw: null,
              appliedRecipient: null,
              ackedTx: null,
            });
          }
          break;
        }
        case "OperationRequested": {
          const op = ops.get(str(a.opId) as Hex);
          if (op) {
            op.requests.push({ attempt: Number(a.attempt), ok: true, ref: ref(e) });
            op.attempts = Math.max(op.attempts, Number(a.attempt));
            if (op.state !== OpState.Acked && op.state !== OpState.Superseded)
              op.state = OpState.Requested;
            tl(e, "request", `Callback requested (attempt ${a.attempt})`, op.opId);
          }
          break;
        }
        case "OperationRequestFailed": {
          const op = ops.get(str(a.opId) as Hex);
          if (op) {
            op.requests.push({
              attempt: Number(a.attempt),
              ok: false,
              errorHash: str(a.errorHash) as Hex,
              ref: ref(e),
            });
            op.attempts = Math.max(op.attempts, Number(a.attempt));
            tl(e, "request_failed", `Callback request rejected (attempt ${a.attempt})`, op.opId);
          }
          break;
        }
        case "OperationAcknowledged": {
          const op = ops.get(str(a.opId) as Hex);
          if (op && op.state !== OpState.Acked) {
            op.state = OpState.Acked;
            op.ackedTx = e.txHash;
          }
          break;
        }
        case "OperationNeedsAttention": {
          const op = ops.get(str(a.opId) as Hex);
          if (op && op.state !== OpState.Acked) op.state = OpState.NeedsAttention;
          if (op) tl(e, "needs_attention", "Delivery needs attention", op.opId);
          break;
        }
        case "OperationSuperseded": {
          const op = ops.get(str(a.opId) as Hex);
          if (op && op.state !== OpState.Acked) op.state = OpState.Superseded;
          break;
        }
        default:
          break;
      }
    } else {
      // Escrow events
      switch (e.name) {
        case "DepositReceived": {
          const id = str(a.depositId) as Hex;
          if (!deps.has(id)) {
            const d: DepositProjection = {
              depositId: id,
              invoiceId,
              chainId: e.chainId,
              escrow: e.contract,
              payer: str(a.payer) as Address,
              receivedRaw: big(a.amount),
              depositedAtSeconds: big(a.depositedAt),
              source: ref(e),
              decided: false,
              decision: 0,
              reason: 0,
              decisionRef: null,
              releaseAmountRaw: 0n,
              refundAmountRaw: 0n,
              releaseOpId: null,
              refundOpId: null,
              releasedConfirmedRaw: 0n,
              refundedConfirmedRaw: 0n,
              releaseRef: null,
              refundRef: null,
              needsAttention: false,
              status: "ESCROWED",
            };
            const pd = pendingDecisions.get(id);
            if (pd) Object.assign(d, pd);
            deps.set(id, d);
            tl(e, "deposit", "Deposit received in escrow", id);
          }
          break;
        }
        case "OperationApplied": {
          const opId = str(a.opId) as Hex;
          const kind = Number(a.kind);
          const result = Number(a.result);
          const op = ops.get(opId);
          if (op && op.appliedResult === null) {
            op.appliedResult = result;
            op.applied = ref(e);
            op.appliedAmountRaw = big(a.amount);
            op.appliedRecipient = str(a.recipient) as Address;
          }
          if (result === RESULT_APPLIED && !appliedSeen.has(opId)) {
            appliedSeen.add(opId);
            const subject = str(a.subjectId) as Hex;
            const amount = big(a.amount);
            if (kind === OpKind.Release) {
              const d = deps.get(subject);
              if (d) {
                d.releasedConfirmedRaw += amount;
                d.releaseRef = ref(e);
              }
              tl(e, "release", "Merchant received the invoice amount", subject);
            } else if (kind === OpKind.Refund) {
              const d = deps.get(subject);
              if (d) {
                d.refundedConfirmedRaw += amount;
                d.refundRef = ref(e);
              }
              tl(e, "refund", "Funds returned to the sender", subject);
            } else if (kind === OpKind.Prepare) {
              tl(e, "prepared", "Escrow prepared");
            } else if (kind === OpKind.Open) {
              tl(e, "opened", "Escrow open for payments");
            } else if (kind === OpKind.Close) {
              tl(e, "closed", "Escrow closed to new deposits");
            }
          }
          break;
        }
        case "LocalPhaseChanged":
          p.localPhase[e.chainId] = Number(a.phase);
          break;
        default:
          break;
      }
    }
  }

  // Masks come from operations the coordinator has acknowledged with an APPLIED escrow result.
  for (const op of ops.values()) {
    if (op.state === OpState.Acked && op.appliedResult === RESULT_APPLIED) {
      if (op.kind === OpKind.Prepare) p.prepareAckMask |= 1 << chainIndex(op.destinationChainId);
      if (op.kind === OpKind.Open) p.openAckMask |= 1 << chainIndex(op.destinationChainId);
    }
    // Releases and refunds are linked to deposits for needs-attention reporting.
    if (
      (op.kind === OpKind.Release || op.kind === OpKind.Refund) &&
      op.state === OpState.NeedsAttention
    ) {
      const d = deps.get(op.subjectId);
      if (d) d.needsAttention = true;
    }
  }

  for (const d of deps.values()) {
    const releaseApplied = d.releasedConfirmedRaw > 0n;
    const refundDue = d.refundAmountRaw;
    const refundApplied = refundDue > 0n && d.refundedConfirmedRaw >= refundDue;
    d.status = depositDisplayStatus({
      decided: d.decided,
      decision: d.decision,
      reason: d.reason,
      releaseApplied,
      refundApplied,
      refundAmountRaw: d.decision === 1 ? d.refundAmountRaw : 0n,
      needsAttention: d.needsAttention && !(releaseApplied || refundApplied),
    });
  }

  p.deposits = [...deps.values()].sort((x, y) =>
    x.source.blockNumber === y.source.blockNumber
      ? x.source.logIndex - y.source.logIndex
      : x.source.blockNumber < y.source.blockNumber
        ? -1
        : 1,
  );
  p.ops = [...ops.values()];
  p.timeline.sort((x, y) => x.at.getTime() - y.at.getTime() || x.logIndex - y.logIndex);
  return p;
}
