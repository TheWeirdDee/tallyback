import { and, eq, notInArray, sql } from "drizzle-orm";
import type { Address, Hex } from "viem";
import {
  callbackAttempts,
  chainEvents,
  deposits,
  invoiceChains,
  invoices,
  operations,
  outbox,
  projectionDirty,
  webhookTargets,
  webhooks,
  type Db,
} from "@tallyback/database";
import {
  OpKind,
  OpState,
  depositDisplayStatus,
  reduceInvoice,
  type ChainEvent,
  type EventRef,
  type InvoiceProjection,
} from "@tallyback/shared";
import { deriveOutboxEvents } from "./outbox-events";
import { type ChainHeads, type ConfirmationPolicy, isConfirmed } from "./rpc";

export interface ProjectorDeps {
  db: Db;
  policyFor(chainId: number): ConfirmationPolicy;
  headsFor(chainId: number): ChainHeads | null;
  /** Escrow address on a payment chain, from the deployment manifest. */
  escrowOf(chainId: number): string;
}

type EventRow = typeof chainEvents.$inferSelect;

function toChainEvent(r: EventRow): ChainEvent {
  return {
    chainId: Number(r.chainId),
    blockNumber: r.blockNumber,
    blockTimestamp: r.blockTimestamp,
    blockHash: r.blockHash as Hex,
    txHash: r.txHash as Hex,
    logIndex: Number(r.logIndex),
    contract: r.contract as Address,
    stream: r.stream as "coordinator" | "escrow",
    name: r.kind,
    args: r.decoded as Record<string, string | number | boolean>,
    finality: r.finality as "included" | "safe" | "finalized",
    firstObservedAt: r.firstObservedAt,
  };
}

/** Loads the canonical events of one invoice (direct and via its operations). */
export async function loadInvoiceEvents(db: Db, invoiceId: Hex): Promise<ChainEvent[]> {
  const rows = await db
    .select()
    .from(chainEvents)
    .where(and(eq(chainEvents.invoiceOnchainId, invoiceId), eq(chainEvents.canonical, true)));
  return rows.map(toChainEvent);
}

/** Applies the confirmation policy so only transfers that satisfy it count as confirmed amounts. */
export function applyConfirmation(
  p: InvoiceProjection,
  confirmed: (r: EventRef) => boolean,
): InvoiceProjection {
  for (const d of p.deposits) {
    if (d.releaseRef && !confirmed(d.releaseRef)) {
      d.releasedConfirmedRaw = 0n;
      d.releaseRef = null;
    }
    if (d.refundRef && !confirmed(d.refundRef)) {
      d.refundedConfirmedRaw = 0n;
      d.refundRef = null;
    }
    const releaseApplied = d.releasedConfirmedRaw > 0n;
    const refundApplied = d.refundAmountRaw > 0n && d.refundedConfirmedRaw >= d.refundAmountRaw;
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
  return p;
}

/**
 * Rebuilds one invoice's projection from canonical events and writes it, plus the outbox events its
 * transitions imply, in a single transaction. Idempotent and reorg safe: it never reads the previous
 * projection to decide what is true.
 */
export async function projectInvoice(
  deps: ProjectorDeps,
  invoiceId: Hex,
  opts: { suppressOutbox?: boolean } = {},
): Promise<InvoiceProjection> {
  const { db } = deps;
  const events = await loadInvoiceEvents(db, invoiceId);
  const confirmed = (r: EventRef) => {
    const heads = deps.headsFor(r.chainId);
    if (!heads) return r.finality !== "included" || deps.policyFor(r.chainId) === "included";
    return isConfirmed(deps.policyFor(r.chainId), r.blockNumber, heads);
  };
  const p = applyConfirmation(reduceInvoice(invoiceId, events), confirmed);

  await db.transaction(async (tx) => {
    const inv = (
      await tx
        .select()
        .from(invoices)
        .where(eq(invoices.onchainId, invoiceId))
        .for("update")
        .limit(1)
    )[0];

    // Deposits: upsert current, remove those no longer canonical (reorg).
    const depIds = p.deposits.map((d) => d.depositId);
    if (depIds.length > 0) {
      await tx
        .delete(deposits)
        .where(
          and(eq(deposits.invoiceOnchainId, invoiceId), notInArray(deposits.depositId, depIds)),
        );
    } else {
      await tx.delete(deposits).where(eq(deposits.invoiceOnchainId, invoiceId));
    }
    for (const d of p.deposits) {
      const row = {
        depositId: d.depositId,
        invoiceOnchainId: invoiceId,
        invoiceUuid: inv?.id ?? null,
        chainId: BigInt(d.chainId),
        escrow: d.escrow.toLowerCase(),
        payer: d.payer.toLowerCase(),
        receivedRaw: d.receivedRaw.toString(),
        depositedAt: new Date(Number(d.depositedAtSeconds) * 1000),
        sourceTx: d.source.txHash,
        sourceBlock: d.source.blockNumber,
        sourceLogIndex: BigInt(d.source.logIndex),
        decision: d.decision,
        reason: d.reason,
        decisionTx: d.decisionRef?.txHash ?? null,
        decisionBlockTimestamp: d.decisionRef?.blockTimestamp ?? null,
        releaseAmountRaw: d.releaseAmountRaw.toString(),
        refundAmountRaw: d.refundAmountRaw.toString(),
        releaseOpId: d.releaseOpId,
        refundOpId: d.refundOpId,
        releasedConfirmedRaw: d.releasedConfirmedRaw.toString(),
        refundedConfirmedRaw: d.refundedConfirmedRaw.toString(),
        status: d.status,
        updatedAt: new Date(),
      };
      await tx
        .insert(deposits)
        .values(row)
        .onConflictDoUpdate({ target: deposits.depositId, set: { ...row } });
    }

    // Operations and attempts.
    const opIds = p.ops.map((o) => o.opId);
    if (opIds.length > 0) {
      await tx
        .delete(operations)
        .where(and(eq(operations.invoiceOnchainId, invoiceId), notInArray(operations.opId, opIds)));
    } else {
      await tx.delete(operations).where(eq(operations.invoiceOnchainId, invoiceId));
    }
    for (const o of p.ops) {
      const financial = o.kind === OpKind.Release || o.kind === OpKind.Refund;
      const dep = financial ? p.deposits.find((d) => d.depositId === o.subjectId) : undefined;
      const row = {
        opId: o.opId,
        invoiceOnchainId: invoiceId,
        depositId: financial ? o.subjectId : null,
        kind: o.kind,
        destinationChainId: BigInt(o.destinationChainId),
        destination: deps.escrowOf(o.destinationChainId).toLowerCase(),
        subjectId: o.subjectId,
        payloadHash: o.payloadHash,
        version: o.version,
        expectedAmountRaw: financial
          ? ((o.kind === OpKind.Release
              ? dep?.releaseAmountRaw
              : dep?.refundAmountRaw
            )?.toString() ?? null)
          : null,
        expectedRecipient:
          financial && dep ? (o.kind === OpKind.Refund ? dep.payer.toLowerCase() : null) : null,
        state: o.state,
        attempts: o.attempts,
        createdTx: o.createdTx,
        createdAtChain: o.createdAtChain,
        appliedResult: o.appliedResult,
        appliedTx: o.applied?.txHash ?? null,
        appliedChainId: o.applied ? BigInt(o.applied.chainId) : null,
        appliedAmountRaw: o.appliedAmountRaw?.toString() ?? null,
        appliedRecipient: o.appliedRecipient?.toLowerCase() ?? null,
        appliedAt: o.applied?.blockTimestamp ?? null,
        ackedTx: o.ackedTx,
        updatedAt: new Date(),
      };
      await tx
        .insert(operations)
        .values(row)
        .onConflictDoUpdate({ target: operations.opId, set: { ...row } });
      await tx.delete(callbackAttempts).where(eq(callbackAttempts.opId, o.opId));
      for (const r of o.requests) {
        await tx
          .insert(callbackAttempts)
          .values({
            opId: o.opId,
            attempt: r.attempt,
            requestTx: r.ref.txHash,
            requestBlock: r.ref.blockNumber,
            status: r.ok ? "REQUESTED" : "REQUEST_REJECTED",
            error: r.errorHash ?? null,
            requestedAt: r.ref.blockTimestamp,
          })
          .onConflictDoNothing();
      }
    }

    if (inv) {
      await tx
        .update(invoices)
        .set({
          phase: p.phase,
          version: p.version,
          prepareAckMask: p.prepareAckMask,
          openAckMask: p.openAckMask,
          winnerDepositId: p.winnerDepositId,
          acceptedChainId: p.acceptedChainId === null ? null : BigInt(p.acceptedChainId),
          lifecycle: p.registered ? "REGISTERED" : inv.lifecycle,
          registrationTx: p.registration?.txHash ?? inv.registrationTx,
          registeredAtChain: p.registration?.blockTimestamp ?? inv.registeredAtChain,
          projectionAsOf: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(invoices.id, inv.id));

      const kindState = (kind: number, chainId: number): string => {
        const op = p.ops.find((o) => o.kind === kind && o.destinationChainId === chainId);
        if (!op) return kind === OpKind.Close ? "NONE" : "PENDING";
        if (op.state === OpState.Acked) return "ACKED";
        if (op.state === OpState.NeedsAttention) return "NEEDS_ATTENTION";
        if (op.state === OpState.Superseded) return "SUPERSEDED";
        return op.state === OpState.Requested ? "REQUESTED" : "PENDING";
      };
      const chains = await tx
        .select()
        .from(invoiceChains)
        .where(eq(invoiceChains.invoiceId, inv.id));
      for (const c of chains) {
        const cid = Number(c.chainId);
        await tx
          .update(invoiceChains)
          .set({
            prepareState: kindState(OpKind.Prepare, cid),
            openState: kindState(OpKind.Open, cid),
            closeState: kindState(OpKind.Close, cid),
            lastVerifiedAt: new Date(),
          })
          .where(and(eq(invoiceChains.invoiceId, inv.id), eq(invoiceChains.chainId, c.chainId)));
      }

      if (!opts.suppressOutbox) {
        const derived = deriveOutboxEvents(p, confirmed);
        for (const ev of derived) {
          const inserted = await tx
            .insert(outbox)
            .values({
              eventId: ev.eventId,
              workspaceId: inv.workspaceId,
              type: ev.type,
              sourceRefs: ev.sourceRefs,
              payload: ev.data,
            })
            .onConflictDoNothing()
            .returning({ eventId: outbox.eventId });
          if (inserted.length === 0) continue;
          const hooks = await tx
            .select({ id: webhooks.id, events: webhooks.events })
            .from(webhooks)
            .where(and(eq(webhooks.workspaceId, inv.workspaceId), eq(webhooks.active, true)));
          for (const h of hooks) {
            if (h.events.includes(ev.type) || h.events.includes("*")) {
              await tx
                .insert(webhookTargets)
                .values({ webhookId: h.id, eventId: ev.eventId })
                .onConflictDoNothing();
            }
          }
        }

        // A settlement that was already reported but is no longer supported by canonical, confirmed
        // chain evidence is an incident: report a correction, never silently rewrite history. Event ids
        // carry the block hash of the transfer, so a settlement re-included in a different block after a
        // reorg is announced again as a new event, following the review.
        const currentIds = new Set(derived.map((e) => e.eventId));
        const priors = await tx
          .select()
          .from(outbox)
          .where(
            and(
              eq(outbox.type, "invoice.settled"),
              sql`${outbox.sourceRefs}->>'invoiceId' = ${invoiceId}`,
            ),
          );
        for (const prior of priors) {
          if (currentIds.has(prior.eventId)) continue;
          const reviewId = `inv:${invoiceId}:settlement_review:${prior.eventId}`;
          const ins = await tx
            .insert(outbox)
            .values({
              eventId: reviewId,
              workspaceId: inv.workspaceId,
              type: "invoice.settlement_review",
              sourceRefs: { invoiceId, reviewOf: prior.eventId },
              payload: {
                invoiceId,
                status: "UNDER_REVIEW",
                reason:
                  "The settlement evidence is no longer canonical. Fetch the invoice for its current state.",
              },
            })
            .onConflictDoNothing()
            .returning({ eventId: outbox.eventId });
          if (ins.length > 0) {
            const hooks = await tx
              .select({ id: webhooks.id, events: webhooks.events })
              .from(webhooks)
              .where(and(eq(webhooks.workspaceId, inv.workspaceId), eq(webhooks.active, true)));
            for (const h of hooks) {
              if (h.events.includes("invoice.settlement_review") || h.events.includes("*")) {
                await tx
                  .insert(webhookTargets)
                  .values({ webhookId: h.id, eventId: reviewId })
                  .onConflictDoNothing();
              }
            }
          }
        }
      }
    }
  });
  return p;
}

/** Consumes the dirty queue. Rows are deleted only after their projection committed. */
export async function drainDirty(deps: ProjectorDeps, limit = 100): Promise<number> {
  const rows = await deps.db.select().from(projectionDirty).limit(limit);
  let n = 0;
  for (const r of rows) {
    await projectInvoice(deps, r.invoiceOnchainId as Hex);
    await deps.db
      .delete(projectionDirty)
      .where(
        and(
          eq(projectionDirty.invoiceOnchainId, r.invoiceOnchainId),
          sql`${projectionDirty.markedAt} <= ${r.markedAt}`,
        ),
      );
    n++;
  }
  return n;
}
