import { InvoicePhase, OpKind, OpState, Reason } from "./protocol";

/** Facts read from chain state (coordinator view plus escrow results). Never from a client. */
export interface InvoiceFacts {
  phase: number;
  chainMask: number;
  openAckMask: number;
  expiresAt: bigint;
  nowSeconds: bigint;
  /** Winner release confirmed by an escrow `OperationApplied` (result APPLIED). */
  releaseApplied: boolean;
  /** A release operation exists and is not yet applied. */
  releasePending: boolean;
  /** Outstanding refund operations (excess or losing). */
  refundsPending: number;
}

export type InvoiceDisplayStatus =
  | "ACTIVATING"
  | "OPEN"
  | "SETTLING"
  | "PAID"
  | "EXPIRED"
  | "CANCELLED"
  | "UNKNOWN";

/**
 * Derived only from chain facts. `PAID` requires a confirmed release; a Committed decision alone is
 * `SETTLING`. Nothing here is time-driven toward success.
 */
export function invoiceDisplayStatus(f: InvoiceFacts): InvoiceDisplayStatus {
  switch (f.phase) {
    case InvoicePhase.Preparing:
      return "ACTIVATING";
    case InvoicePhase.Open: {
      const fullyOpen = (f.openAckMask & f.chainMask) === f.chainMask;
      return fullyOpen ? "OPEN" : "ACTIVATING";
    }
    case InvoicePhase.Committed:
      return f.releaseApplied ? "PAID" : "SETTLING";
    case InvoicePhase.Expired:
      return "EXPIRED";
    case InvoicePhase.Cancelled:
      return "CANCELLED";
    default:
      return "UNKNOWN";
  }
}

/** The link may be offered to payers only when every selected escrow acknowledged OPEN. */
export function isPayable(f: InvoiceFacts): boolean {
  return (
    f.phase === InvoicePhase.Open &&
    (f.openAckMask & f.chainMask) === f.chainMask &&
    f.nowSeconds < f.expiresAt
  );
}

export type DepositDisplayStatus =
  | "SUBMITTED"
  | "ESCROWED"
  | "ACCEPTED_SETTLING"
  | "SETTLED"
  | "SETTLED_EXCESS_PENDING"
  | "REFUND_AUTHORIZED"
  | "REFUNDED"
  | "DELIVERY_FAILED"
  | "UNKNOWN";

export interface DepositFacts {
  decided: boolean;
  decision: number;
  reason: number;
  releaseApplied: boolean;
  /** Refund op confirmed applied for the refund allocation, if any. */
  refundApplied: boolean;
  refundAmountRaw: bigint;
  /** True when an operation reached NeedsAttention (automated budget spent). */
  needsAttention: boolean;
}

export function depositDisplayStatus(d: DepositFacts): DepositDisplayStatus {
  if (!d.decided) return "ESCROWED";
  if (d.needsAttention) return "DELIVERY_FAILED";
  if (d.decision === 1) {
    if (!d.releaseApplied) return "ACCEPTED_SETTLING";
    if (d.refundAmountRaw > 0n && !d.refundApplied) return "SETTLED_EXCESS_PENDING";
    return "SETTLED";
  }
  if (d.decision === 2) return d.refundApplied ? "REFUNDED" : "REFUND_AUTHORIZED";
  return "UNKNOWN";
}

export function reasonLabel(reason: number): string {
  switch (reason) {
    case Reason.Winner:
      return "Winning deposit";
    case Reason.Duplicate:
      return "Another deposit settled this invoice first";
    case Reason.Underpaid:
      return "Amount was less than the invoice total";
    case Reason.Expired:
      return "Reached the coordinator after the invoice expired";
    case Reason.Cancelled:
      return "The merchant cancelled the invoice";
    case Reason.InvalidTerms:
      return "Terms did not match";
    default:
      return "Not decided";
  }
}

export function isFinancialKind(kind: number): boolean {
  return kind === OpKind.Release || kind === OpKind.Refund;
}

export function isTerminalOpState(state: number): boolean {
  return state === OpState.Acked || state === OpState.Superseded;
}
