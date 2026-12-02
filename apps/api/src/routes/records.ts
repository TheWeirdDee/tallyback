import { Readable } from "node:stream";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { callbackAttempts, deposits, invoices, operations } from "@tallyback/database";
import {
  OP_KIND_NAMES,
  OP_STATE_NAMES,
  PAYMENT_CHAINS,
  REASON_NAMES,
  chainLabel,
  formatUsdc,
} from "@tallyback/shared";
import type { AppContext } from "../context";
import { csvRow } from "../lib/csv";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { badRequest, notFound } from "../lib/errors";
import { explorerRef } from "../lib/invoice-view";
import { defineRoute } from "../lib/route";
import { hash32, isoDate, pagination, rawAmount, wid } from "../lib/schemas";

const DECISION_NAMES = ["NONE", "ACCEPT", "REFUND"];

const depositView = z.object({
  depositId: hash32,
  invoiceId: hash32,
  invoiceUuid: z.string().nullable(),
  invoiceReference: z.string().nullable(),
  chainId: z.number(),
  chainName: z.string(),
  payer: z.string(),
  receivedRaw: rawAmount,
  receivedFormatted: z.string(),
  depositedAt: isoDate,
  decision: z.enum(["NONE", "ACCEPT", "REFUND"]),
  reason: z.string(),
  status: z.string(),
  releaseAmountRaw: rawAmount,
  refundAmountRaw: rawAmount,
  releasedConfirmedRaw: rawAmount,
  refundedConfirmedRaw: rawAmount,
  winner: z.boolean(),
  sourceTx: z.object({ hash: hash32, explorerUrl: z.string() }),
  decisionTx: z.object({ hash: hash32, explorerUrl: z.string() }).nullable(),
});

type DepRow = typeof deposits.$inferSelect;

function toDepositView(d: DepRow, ref: string | null, invUuid: string | null) {
  return {
    depositId: d.depositId as `0x${string}`,
    invoiceId: d.invoiceOnchainId as `0x${string}`,
    invoiceUuid: invUuid,
    invoiceReference: ref,
    chainId: Number(d.chainId),
    chainName: chainLabel(Number(d.chainId)),
    payer: d.payer,
    receivedRaw: d.receivedRaw,
    receivedFormatted: `${formatUsdc(BigInt(d.receivedRaw))} USDC`,
    depositedAt: d.depositedAt.toISOString(),
    decision: (DECISION_NAMES[d.decision] ?? "NONE") as "NONE" | "ACCEPT" | "REFUND",
    reason: REASON_NAMES[d.reason] ?? "None",
    status: d.status,
    releaseAmountRaw: d.releaseAmountRaw,
    refundAmountRaw: d.refundAmountRaw,
    releasedConfirmedRaw: d.releasedConfirmedRaw,
    refundedConfirmedRaw: d.refundedConfirmedRaw,
    winner: d.decision === 1,
    sourceTx: {
      hash: d.sourceTx as `0x${string}`,
      explorerUrl: explorerRef(Number(d.chainId), d.sourceTx),
    },
    decisionTx: d.decisionTx
      ? { hash: d.decisionTx as `0x${string}`, explorerUrl: explorerRef(5318007, d.decisionTx) }
      : null,
  };
}

/** Tenant filter: a deposit is visible only through an invoice owned by the workspace. */
const wsDeposits = (workspaceId: string) => eq(invoices.workspaceId, workspaceId);

/** Nearest-rank percentile of an ascending-sorted sample. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
}

export function registerRecordRoutes(app: FastifyInstance, ctx: AppContext): void {
  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/payments",
    summary: "Deposits across the workspace's invoices",
    tags: ["Payments"],
    auth: { workspace: "read", scope: "payments:read" },
    params: wid,
    query: pagination.extend({
      status: z.string().max(40).optional(),
      chain: z.coerce.number().int().optional(),
      invoice: hash32.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
    }),
    response: z.array(depositView),
    handler: async ({ app: c, workspaceId, query }) => {
      const cur = decodeCursor(c.env.SESSION_SECRET, query.cursor);
      const conds = [wsDeposits(workspaceId!)];
      if (query.status) conds.push(eq(deposits.status, query.status));
      if (query.chain) conds.push(eq(deposits.chainId, BigInt(query.chain)));
      if (query.invoice) conds.push(eq(deposits.invoiceOnchainId, query.invoice.toLowerCase()));
      if (query.from) conds.push(gte(deposits.depositedAt, new Date(query.from)));
      if (query.to) conds.push(lte(deposits.depositedAt, new Date(query.to)));
      if (cur)
        conds.push(
          sql`(${deposits.depositedAt}, ${deposits.depositId}) < (${new Date(cur.t)}, ${cur.id})`,
        );
      const rows = await c.db.db
        .select({ d: deposits, ref: invoices.reference, iid: invoices.id })
        .from(deposits)
        .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
        .where(and(...conds))
        .orderBy(desc(deposits.depositedAt), desc(deposits.depositId))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const next =
        rows.length > query.limit && last
          ? encodeCursor(c.env.SESSION_SECRET, {
              t: last.d.depositedAt.toISOString(),
              id: last.d.depositId,
            })
          : undefined;
      return {
        data: page.map((r) => toDepositView(r.d, r.ref, r.iid)),
        meta: { nextCursor: next, asOf: c.now().toISOString() },
      };
    },
  });

  const opView = z.object({
    opId: hash32,
    kind: z.string(),
    state: z.string(),
    attempts: z.number(),
    destinationChainId: z.number(),
    destinationTx: z.object({ hash: hash32, explorerUrl: z.string() }).nullable(),
    appliedAmountRaw: rawAmount.nullable(),
    appliedRecipient: z.string().nullable(),
    requests: z.array(
      z.object({
        attempt: z.number(),
        status: z.string(),
        requestTx: z.object({ hash: hash32, explorerUrl: z.string() }),
      }),
    ),
    /** True when the automated retry budget is spent and a manual retry may be requested on chain. */
    retryEligible: z.boolean(),
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/payments/{depositId}",
    summary: "One deposit with its decision, operations and transaction links",
    tags: ["Payments"],
    auth: { workspace: "read", scope: "payments:read" },
    params: wid.extend({ depositId: hash32 }),
    response: z.object({ deposit: depositView, operations: z.array(opView) }),
    handler: async ({ app: c, workspaceId, params }) => {
      const r = (
        await c.db.db
          .select({ d: deposits, ref: invoices.reference, iid: invoices.id })
          .from(deposits)
          .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
          .where(
            and(eq(deposits.depositId, params.depositId.toLowerCase()), wsDeposits(workspaceId!)),
          )
          .limit(1)
      )[0];
      if (!r) throw notFound();
      const ops = await c.db.db
        .select()
        .from(operations)
        .where(eq(operations.depositId, r.d.depositId));
      const atts = ops.length
        ? await c.db.db
            .select()
            .from(callbackAttempts)
            .where(
              inArray(
                callbackAttempts.opId,
                ops.map((o) => o.opId),
              ),
            )
        : [];
      return {
        data: {
          deposit: toDepositView(r.d, r.ref, r.iid),
          operations: ops.map((o) => ({
            opId: o.opId as `0x${string}`,
            kind: OP_KIND_NAMES[o.kind] ?? "Unknown",
            state: OP_STATE_NAMES[o.state] ?? "Unknown",
            attempts: o.attempts,
            destinationChainId: Number(o.destinationChainId),
            destinationTx: o.appliedTx
              ? {
                  hash: o.appliedTx as `0x${string}`,
                  explorerUrl: explorerRef(
                    Number(o.appliedChainId ?? o.destinationChainId),
                    o.appliedTx,
                  ),
                }
              : null,
            appliedAmountRaw: o.appliedAmountRaw,
            appliedRecipient: o.appliedRecipient,
            requests: atts
              .filter((a) => a.opId === o.opId)
              .map((a) => ({
                attempt: a.attempt,
                status: a.status,
                requestTx: {
                  hash: a.requestTx as `0x${string}`,
                  explorerUrl: explorerRef(5318007, a.requestTx),
                },
              })),
            retryEligible: o.state === 5,
          })),
        },
      };
    },
  });

  const refundView = z.object({
    opId: hash32,
    depositId: hash32,
    invoiceId: hash32,
    invoiceReference: z.string().nullable(),
    chainId: z.number(),
    chainName: z.string(),
    amountRaw: rawAmount,
    amountFormatted: z.string(),
    kind: z.enum(["LOSING_DEPOSIT", "EXCESS_OF_WINNER"]),
    reason: z.string(),
    recipient: z.string(),
    state: z.string(),
    status: z.enum(["PENDING", "RETURNED", "FAILED"]),
    attempts: z.number(),
    refundTx: z.object({ hash: hash32, explorerUrl: z.string() }).nullable(),
    retryEligible: z.boolean(),
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/refunds",
    summary: "Refund operations, including excess returned to a winning payer",
    tags: ["Payments"],
    auth: { workspace: "read", scope: "payments:read" },
    params: wid,
    query: pagination.extend({
      status: z.enum(["PENDING", "RETURNED", "FAILED"]).optional(),
      chain: z.coerce.number().int().optional(),
    }),
    response: z.array(refundView),
    handler: async ({ app: c, workspaceId, query }) => {
      const cur = decodeCursor(c.env.SESSION_SECRET, query.cursor);
      const conds = [wsDeposits(workspaceId!), eq(operations.kind, 5)];
      if (query.chain) conds.push(eq(operations.destinationChainId, BigInt(query.chain)));
      if (query.status === "RETURNED") conds.push(sql`${operations.appliedResult} = 1`);
      if (query.status === "FAILED") conds.push(eq(operations.state, 5));
      if (query.status === "PENDING")
        conds.push(sql`${operations.appliedResult} is null and ${operations.state} <> 5`);
      if (cur)
        conds.push(
          sql`(${operations.createdAtChain}, ${operations.opId}) < (${new Date(cur.t)}, ${cur.id})`,
        );
      const rows = await c.db.db
        .select({ o: operations, d: deposits, ref: invoices.reference })
        .from(operations)
        .innerJoin(deposits, eq(deposits.depositId, operations.depositId))
        .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
        .where(and(...conds))
        .orderBy(desc(operations.createdAtChain), desc(operations.opId))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const next =
        rows.length > query.limit && last
          ? encodeCursor(c.env.SESSION_SECRET, {
              t: last.o.createdAtChain.toISOString(),
              id: last.o.opId,
            })
          : undefined;
      return {
        data: page.map(({ o, d, ref }) => {
          const amount = BigInt(d.refundAmountRaw);
          const returned = o.appliedResult === 1;
          return {
            opId: o.opId as `0x${string}`,
            depositId: d.depositId as `0x${string}`,
            invoiceId: d.invoiceOnchainId as `0x${string}`,
            invoiceReference: ref,
            chainId: Number(o.destinationChainId),
            chainName: chainLabel(Number(o.destinationChainId)),
            amountRaw: amount.toString(),
            amountFormatted: `${formatUsdc(amount)} USDC`,
            kind: (d.decision === 1 ? "EXCESS_OF_WINNER" : "LOSING_DEPOSIT") as
              "LOSING_DEPOSIT" | "EXCESS_OF_WINNER",
            reason: REASON_NAMES[d.reason] ?? "None",
            recipient: d.payer,
            state: OP_STATE_NAMES[o.state] ?? "Unknown",
            status: (returned ? "RETURNED" : o.state === 5 ? "FAILED" : "PENDING") as
              "PENDING" | "RETURNED" | "FAILED",
            attempts: o.attempts,
            refundTx: o.appliedTx
              ? {
                  hash: o.appliedTx as `0x${string}`,
                  explorerUrl: explorerRef(
                    Number(o.appliedChainId ?? o.destinationChainId),
                    o.appliedTx,
                  ),
                }
              : null,
            retryEligible: o.state === 5,
          };
        }),
        meta: { nextCursor: next, asOf: c.now().toISOString() },
      };
    },
  });

  const analyticsView = z.object({
    interval: z.object({
      from: isoDate.nullable(),
      to: isoDate.nullable(),
      timezone: z.literal("UTC"),
    }),
    chain: z.number().nullable(),
    invoiceCount: z.number(),
    depositCount: z.number(),
    confirmedPrincipalRaw: rawAmount,
    refundedRaw: rawAmount,
    pendingLiabilityRaw: rawAmount,
    undecidedDepositsRaw: rawAmount,
    perChain: z.array(
      z.object({
        chainId: z.number(),
        name: z.string(),
        confirmedPrincipalRaw: rawAmount,
        refundedRaw: rawAmount,
        pendingLiabilityRaw: rawAmount,
      }),
    ),
    timing: z.object({
      method: z.string(),
      sampleSize: z.number(),
      excludedMissing: z.number(),
      p50Seconds: z.number().nullable(),
      p95Seconds: z.number().nullable(),
      note: z.string().nullable(),
    }),
    observedFees: z.array(
      z.object({ currency: z.string(), totalRaw: rawAmount, samples: z.number() }),
    ),
    feesNote: z.string().nullable(),
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/analytics",
    summary: "Totals, timing distribution and observed fees from confirmed chain records",
    tags: ["Analytics"],
    auth: { workspace: "read", scope: "analytics:read" },
    params: wid,
    query: z.object({
      from: isoDate.optional(),
      to: isoDate.optional(),
      chain: z.coerce.number().int().optional(),
    }),
    response: analyticsView,
    handler: async ({ app: c, workspaceId, query }) => {
      const from = query.from ? new Date(query.from) : null;
      const to = query.to ? new Date(query.to) : null;
      const conds = [wsDeposits(workspaceId!)];
      if (query.chain) conds.push(eq(deposits.chainId, BigInt(query.chain)));
      if (from) conds.push(gte(deposits.depositedAt, from));
      if (to) conds.push(lte(deposits.depositedAt, to));
      const depRows = await c.db.db
        .select({ d: deposits })
        .from(deposits)
        .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
        .where(and(...conds));

      const per = new Map<number, { conf: bigint; ref: bigint; pend: bigint }>();
      let conf = 0n;
      let refd = 0n;
      let pend = 0n;
      let undecided = 0n;
      for (const { d } of depRows) {
        const cid = Number(d.chainId);
        const p = per.get(cid) ?? { conf: 0n, ref: 0n, pend: 0n };
        const rel = BigInt(d.releasedConfirmedRaw);
        const rf = BigInt(d.refundedConfirmedRaw);
        const remaining = BigInt(d.receivedRaw) - rel - rf;
        p.conf += rel;
        p.ref += rf;
        p.pend += remaining;
        per.set(cid, p);
        conf += rel;
        refd += rf;
        pend += remaining;
        if (d.decision === 0) undecided += BigInt(d.receivedRaw);
      }

      const invConds = [
        eq(invoices.workspaceId, workspaceId!),
        eq(invoices.lifecycle, "REGISTERED"),
      ];
      if (from) invConds.push(gte(invoices.createdAt, from));
      if (to) invConds.push(lte(invoices.createdAt, to));
      const invoiceCount = Number(
        (
          await c.db.db
            .select({ n: sql<number>`count(*)` })
            .from(invoices)
            .where(and(...invConds))
        )[0]!.n,
      );

      // Deposit-to-transfer time uses the same chain's block timestamps for both ends (release and
      // refund execute on the origin chain), so cross-chain clock skew does not enter the sample.
      const timingRows = await c.db.db
        .select({ at: operations.appliedAt, dep: deposits.depositedAt })
        .from(operations)
        .innerJoin(deposits, eq(deposits.depositId, operations.depositId))
        .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
        .where(
          and(...conds, sql`${operations.kind} in (4, 5)`, sql`${operations.appliedResult} = 1`),
        );
      const secs = timingRows.map((r) =>
        r.at && r.dep ? (r.at.getTime() - r.dep.getTime()) / 1000 : null,
      );
      const valid = secs.filter((x): x is number => x !== null && x >= 0).sort((a, b) => a - b);
      const fees = await c.db.db
        .select({
          cur: callbackAttempts.nativeCurrency,
          total: sql<string>`sum(${callbackAttempts.costRaw})`,
          n: sql<number>`count(*)`,
        })
        .from(callbackAttempts)
        .innerJoin(operations, eq(operations.opId, callbackAttempts.opId))
        .innerJoin(invoices, sql`${invoices.onchainId} = ${operations.invoiceOnchainId}`)
        .where(
          and(eq(invoices.workspaceId, workspaceId!), sql`${callbackAttempts.costRaw} is not null`),
        )
        .groupBy(callbackAttempts.nativeCurrency);

      return {
        data: {
          interval: {
            from: from?.toISOString() ?? null,
            to: to?.toISOString() ?? null,
            timezone: "UTC" as const,
          },
          chain: query.chain ?? null,
          invoiceCount,
          depositCount: depRows.length,
          confirmedPrincipalRaw: conf.toString(),
          refundedRaw: refd.toString(),
          pendingLiabilityRaw: pend.toString(),
          undecidedDepositsRaw: undecided.toString(),
          perChain: PAYMENT_CHAINS.map((p) => {
            const v = per.get(p.id) ?? { conf: 0n, ref: 0n, pend: 0n };
            return {
              chainId: p.id,
              name: p.name,
              confirmedPrincipalRaw: v.conf.toString(),
              refundedRaw: v.ref.toString(),
              pendingLiabilityRaw: v.pend.toString(),
            };
          }),
          timing: {
            method:
              "Seconds from the deposit's origin block timestamp to the confirmed release or refund on the same chain. Observer polling is not included.",
            sampleSize: valid.length,
            excludedMissing: secs.length - valid.length,
            p50Seconds: percentile(valid, 50),
            p95Seconds: percentile(valid, 95),
            note:
              valid.length === 0
                ? "Not enough completed payments"
                : valid.length < 5
                  ? "Small sample: treat percentiles as indicative only."
                  : null,
          },
          observedFees: fees
            .filter((f) => f.cur)
            .map((f) => ({ currency: f.cur!, totalRaw: String(f.total), samples: Number(f.n) })),
          feesNote:
            fees.length === 0
              ? "No fee samples have been recorded for these operations."
              : "Native currencies are never summed together.",
        },
        meta: { asOf: c.now().toISOString() },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/export",
    summary: "CSV export (formula-safe, UTC, raw and formatted units)",
    tags: ["Exports"],
    auth: { workspace: "read" },
    params: wid,
    query: z.object({
      type: z.enum(["invoices", "payments", "refunds"]),
      from: isoDate.optional(),
      to: isoDate.optional(),
    }),
    response: z.unknown(),
    handler: async ({ app: c, workspaceId, query, reply }) => {
      const from = query.from ? new Date(query.from) : null;
      const to = query.to ? new Date(query.to) : null;
      if (from && to && from > to)
        throw badRequest("The start date must not be after the end date");
      const ws = workspaceId!;
      async function* rows(): AsyncGenerator<string> {
        if (query.type === "invoices") {
          yield csvRow([
            "invoice_id",
            "public_id",
            "reference",
            "title",
            "status_phase",
            "lifecycle",
            "amount_raw",
            "amount_usdc",
            "chains",
            "merchant",
            "expires_at_utc",
            "created_at_utc",
            "registration_tx",
            "winner_deposit_id",
          ]);
          let cursor: { t: Date; id: string } | null = null;
          for (;;) {
            const conds = [eq(invoices.workspaceId, ws)];
            if (from) conds.push(gte(invoices.createdAt, from));
            if (to) conds.push(lte(invoices.createdAt, to));
            if (cursor)
              conds.push(
                sql`(${invoices.createdAt}, ${invoices.id}) < (${cursor.t}, ${cursor.id})`,
              );
            const batch = await c.db.db
              .select()
              .from(invoices)
              .where(and(...conds))
              .orderBy(desc(invoices.createdAt), desc(invoices.id))
              .limit(500);
            if (batch.length === 0) return;
            for (const r of batch) {
              yield csvRow([
                r.onchainId,
                r.publicId,
                r.reference,
                r.title,
                r.phase,
                r.lifecycle,
                r.amountRaw,
                formatUsdc(BigInt(r.amountRaw)),
                [r.chainMask & 1 ? "base-sepolia" : "", r.chainMask & 2 ? "unichain-sepolia" : ""]
                  .filter(Boolean)
                  .join("|"),
                r.merchant,
                r.expiresAt,
                r.createdAt,
                r.registrationTx,
                r.winnerDepositId,
              ]);
            }
            const last = batch[batch.length - 1]!;
            cursor = { t: last.createdAt, id: last.id };
            if (batch.length < 500) return;
          }
        } else if (query.type === "payments") {
          yield csvRow([
            "deposit_id",
            "invoice_id",
            "invoice_reference",
            "chain_id",
            "token",
            "payer",
            "received_raw",
            "received_usdc",
            "decision",
            "reason",
            "status",
            "release_raw",
            "refund_raw",
            "released_confirmed_raw",
            "refunded_confirmed_raw",
            "deposited_at_utc",
            "source_tx",
            "decision_tx",
          ]);
          let cursor: { t: Date; id: string } | null = null;
          for (;;) {
            const conds = [eq(invoices.workspaceId, ws)];
            if (from) conds.push(gte(deposits.depositedAt, from));
            if (to) conds.push(lte(deposits.depositedAt, to));
            if (cursor)
              conds.push(
                sql`(${deposits.depositedAt}, ${deposits.depositId}) < (${cursor.t}, ${cursor.id})`,
              );
            const batch = await c.db.db
              .select({ d: deposits, ref: invoices.reference })
              .from(deposits)
              .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
              .where(and(...conds))
              .orderBy(desc(deposits.depositedAt), desc(deposits.depositId))
              .limit(500);
            if (batch.length === 0) return;
            for (const { d, ref } of batch) {
              yield csvRow([
                d.depositId,
                d.invoiceOnchainId,
                ref,
                Number(d.chainId),
                "USDC",
                d.payer,
                d.receivedRaw,
                formatUsdc(BigInt(d.receivedRaw)),
                DECISION_NAMES[d.decision],
                REASON_NAMES[d.reason],
                d.status,
                d.releaseAmountRaw,
                d.refundAmountRaw,
                d.releasedConfirmedRaw,
                d.refundedConfirmedRaw,
                d.depositedAt,
                d.sourceTx,
                d.decisionTx,
              ]);
            }
            const last = batch[batch.length - 1]!.d;
            cursor = { t: last.depositedAt, id: last.depositId };
            if (batch.length < 500) return;
          }
        } else {
          yield csvRow([
            "op_id",
            "deposit_id",
            "invoice_id",
            "chain_id",
            "amount_raw",
            "amount_usdc",
            "kind",
            "reason",
            "recipient",
            "state",
            "applied",
            "attempts",
            "refund_tx",
          ]);
          let cursor: { t: Date; id: string } | null = null;
          for (;;) {
            const conds = [eq(invoices.workspaceId, ws), eq(operations.kind, 5)];
            if (from) conds.push(gte(operations.createdAtChain, from));
            if (to) conds.push(lte(operations.createdAtChain, to));
            if (cursor)
              conds.push(
                sql`(${operations.createdAtChain}, ${operations.opId}) < (${cursor.t}, ${cursor.id})`,
              );
            const batch = await c.db.db
              .select({ o: operations, d: deposits })
              .from(operations)
              .innerJoin(deposits, eq(deposits.depositId, operations.depositId))
              .innerJoin(invoices, eq(invoices.id, deposits.invoiceUuid))
              .where(and(...conds))
              .orderBy(desc(operations.createdAtChain), desc(operations.opId))
              .limit(500);
            if (batch.length === 0) return;
            for (const { o, d } of batch) {
              yield csvRow([
                o.opId,
                d.depositId,
                d.invoiceOnchainId,
                Number(o.destinationChainId),
                d.refundAmountRaw,
                formatUsdc(BigInt(d.refundAmountRaw)),
                d.decision === 1 ? "EXCESS_OF_WINNER" : "LOSING_DEPOSIT",
                REASON_NAMES[d.reason],
                d.payer,
                OP_STATE_NAMES[o.state],
                o.appliedResult === 1 ? "yes" : "no",
                o.attempts,
                o.appliedTx,
              ]);
            }
            const last = batch[batch.length - 1]!.o;
            cursor = { t: last.createdAtChain, id: last.opId };
            if (batch.length < 500) return;
          }
        }
      }
      reply
        .header("content-type", "text/csv; charset=utf-8")
        .header("content-disposition", `attachment; filename="tallyback-${query.type}.csv"`)
        .header("cache-control", "no-store")
        .send(Readable.from(rows(), { objectMode: false }));
      return { data: null, raw: true };
    },
  });
}
