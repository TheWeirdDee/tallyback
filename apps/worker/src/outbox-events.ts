import type { Hex } from "viem";
import {
  INVOICE_PHASE_NAMES,
  InvoicePhase,
  OP_KIND_NAMES,
  OpState,
  REASON_NAMES,
  type DepositProjection,
  type EventRef,
  type InvoiceProjection,
} from "@tallyback/shared";

export interface OutEvent {
  eventId: string;
  type: string;
  data: Record<string, unknown>;
  sourceRefs: Record<string, unknown>;
}

export const WEBHOOK_EVENT_TYPES = [
  "invoice.registered",
  "invoice.opened",
  "deposit.received",
  "deposit.decided",
  "invoice.settled",
  "refund.completed",
  "invoice.expired",
  "invoice.cancelled",
  "operation.delivery_failed",
  "invoice.settlement_review",
] as const;

const prov = (r: EventRef | null) =>
  r
    ? {
        chainId: r.chainId,
        txHash: r.txHash,
        blockHash: r.blockHash,
        blockNumber: r.blockNumber.toString(),
        logIndex: r.logIndex,
        finality: r.finality,
      }
    : {};

/**
 * Semantic events for one invoice, derived from its projection. Event ids are deterministic per
 * transition, so re-projecting never produces a second event. `isConfirmed` applies the configured
 * confirmation policy: settlement and refund completion are only reported once their transfer
 * satisfies it, never on a winner commitment or a bare callback request.
 */
export function deriveOutboxEvents(
  p: InvoiceProjection,
  isConfirmed: (r: EventRef) => boolean,
): OutEvent[] {
  const out: OutEvent[] = [];
  const inv = p.invoiceId;
  if (p.registered && p.registration) {
    out.push({
      eventId: `inv:${inv}:registered`,
      type: "invoice.registered",
      data: { invoiceId: inv, status: "REGISTERED", ...prov(p.registration) },
      sourceRefs: { invoiceId: inv },
    });
  }
  const fullyOpen = p.chainMask !== 0 && (p.openAckMask & p.chainMask) === p.chainMask;
  if (fullyOpen && (p.phase === InvoicePhase.Open || p.phase === InvoicePhase.Committed)) {
    out.push({
      eventId: `inv:${inv}:opened`,
      type: "invoice.opened",
      data: { invoiceId: inv, status: "OPEN" },
      sourceRefs: { invoiceId: inv },
    });
  }
  if (p.phase === InvoicePhase.Expired) {
    out.push({
      eventId: `inv:${inv}:expired`,
      type: "invoice.expired",
      data: { invoiceId: inv, status: INVOICE_PHASE_NAMES[p.phase]!.toUpperCase() },
      sourceRefs: { invoiceId: inv },
    });
  }
  if (p.phase === InvoicePhase.Cancelled) {
    out.push({
      eventId: `inv:${inv}:cancelled`,
      type: "invoice.cancelled",
      data: { invoiceId: inv, status: "CANCELLED" },
      sourceRefs: { invoiceId: inv },
    });
  }
  for (const d of p.deposits) {
    out.push({
      eventId: `dep:${d.depositId}:received`,
      type: "deposit.received",
      data: {
        invoiceId: inv,
        depositId: d.depositId,
        chainId: d.chainId,
        amountRaw: d.receivedRaw.toString(),
        status: "ESCROWED",
        ...prov(d.source),
      },
      sourceRefs: { invoiceId: inv, depositId: d.depositId },
    });
    if (d.decided && d.decisionRef) {
      out.push({
        eventId: `dep:${d.depositId}:decided`,
        type: "deposit.decided",
        data: {
          invoiceId: inv,
          depositId: d.depositId,
          chainId: d.chainId,
          amountRaw: d.receivedRaw.toString(),
          status: d.decision === 1 ? "ACCEPTED" : "REFUND_AUTHORIZED",
          reason: REASON_NAMES[d.reason] ?? "Unknown",
          opId: d.decision === 1 ? d.releaseOpId : d.refundOpId,
          ...prov(d.decisionRef),
        },
        sourceRefs: { invoiceId: inv, depositId: d.depositId },
      });
    }
    out.push(...settledAndRefunds(inv, d, isConfirmed));
  }
  for (const op of p.ops) {
    if (op.state === OpState.NeedsAttention) {
      out.push({
        eventId: `op:${op.opId}:delivery_failed`,
        type: "operation.delivery_failed",
        data: {
          invoiceId: inv,
          opId: op.opId,
          depositId: op.kind === 4 || op.kind === 5 ? op.subjectId : undefined,
          chainId: op.destinationChainId,
          status: "NEEDS_ATTENTION",
          reason: `${OP_KIND_NAMES[op.kind] ?? "Operation"} delivery needs attention after ${op.attempts} requests`,
        },
        sourceRefs: { invoiceId: inv, opId: op.opId },
      });
    }
  }
  return out;
}

function settledAndRefunds(
  inv: Hex,
  d: DepositProjection,
  isConfirmed: (r: EventRef) => boolean,
): OutEvent[] {
  const out: OutEvent[] = [];
  if (
    d.decision === 1 &&
    d.releaseRef &&
    d.releasedConfirmedRaw >= d.releaseAmountRaw &&
    isConfirmed(d.releaseRef)
  ) {
    out.push({
      eventId: `inv:${inv}:settled:${d.releaseRef.blockHash}`,
      type: "invoice.settled",
      data: {
        invoiceId: inv,
        depositId: d.depositId,
        opId: d.releaseOpId,
        chainId: d.releaseRef.chainId,
        amountRaw: d.releaseAmountRaw.toString(),
        status: "PAID",
        ...prov(d.releaseRef),
      },
      sourceRefs: { invoiceId: inv, depositId: d.depositId },
    });
  }
  if (
    d.refundAmountRaw > 0n &&
    d.refundRef &&
    d.refundedConfirmedRaw >= d.refundAmountRaw &&
    isConfirmed(d.refundRef)
  ) {
    out.push({
      eventId: `dep:${d.depositId}:refund_completed:${d.refundRef.blockHash}`,
      type: "refund.completed",
      data: {
        invoiceId: inv,
        depositId: d.depositId,
        opId: d.refundOpId,
        chainId: d.refundRef.chainId,
        amountRaw: d.refundAmountRaw.toString(),
        status: "REFUNDED",
        reason: REASON_NAMES[d.reason] ?? "Unknown",
        ...prov(d.refundRef),
      },
      sourceRefs: { invoiceId: inv, depositId: d.depositId },
    });
  }
  return out;
}
