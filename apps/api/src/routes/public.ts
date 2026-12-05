import { Readable } from "node:stream";
import { desc, eq, and, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { isAddress, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  checkpoints,
  deposits,
  evidenceRuns,
  healthSnapshots,
  invoices,
  operations,
  projectionConflicts,
  invoiceChains,
} from "@tallyback/database";
import {
  FAUCETS,
  PAYMENT_CHAINS,
  REASON_NAMES,
  chainLabel,
  formatUsdc,
  parseRaw,
  MAX_DEPOSIT_RAW,
  MIN_DEPOSIT_RAW,
  invoiceDisplayStatus,
  isPayable,
} from "@tallyback/shared";
import { erc20Abi, invoiceEscrowAbi } from "@tallyback/shared/abi";
import type { AppContext } from "../context";
import {
  approveCalldata,
  clientFor,
  depositCalldata,
  manifestChain,
  readLocalPhase,
  readOnchainInvoice,
  coordinatorAddress,
} from "../lib/chain";
import { badRequest, notFound } from "../lib/errors";
import { explorerRef } from "../lib/invoice-view";
import { renderDocument, type PdfLine } from "../lib/pdf";
import { LIMITS } from "../lib/rate-limit";
import { defineRoute } from "../lib/route";
import { addressSchema, chainIdSchema, hash32, isoDate, rawAmount } from "../lib/schemas";

const publicId = z.object({ publicId: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/) });

const chainOption = z.object({
  chainId: z.number(),
  name: z.string(),
  nativeSymbol: z.string(),
  token: z.object({ address: addressSchema, symbol: z.literal("USDC"), decimals: z.literal(6) }),
  escrow: addressSchema,
  recipient: addressSchema,
  localPhase: z.number(),
  explorer: z.string(),
});

const publicInvoice = z.object({
  publicId: z.string(),
  reference: z.string(),
  title: z.string(),
  merchantDisplayName: z.string().nullable(),
  amountRaw: rawAmount,
  amountFormatted: z.string(),
  expiresAt: isoDate,
  note: z.string().nullable(),
  phase: z.number(),
  displayStatus: z.string(),
  chainOptions: z.array(chainOption),
  termsHash: hash32.nullable(),
  coordinator: addressSchema,
  payable: z.boolean(),
  /** MATCH when the chain's terms equal the stored ones; anything else disables payment. */
  verification: z.enum(["MATCH", "MISMATCH", "UNAVAILABLE", "NOT_REGISTERED"]),
  stale: z.boolean(),
  asOf: isoDate,
  faucets: z.object({ circleUsdc: z.string() }),
});

type InvRow = typeof invoices.$inferSelect;

async function loadByPublicId(c: AppContext, id: string): Promise<InvRow> {
  const r = (await c.db.db.select().from(invoices).where(eq(invoices.publicId, id)).limit(1))[0];
  if (!r) throw notFound("This invoice link is not valid.");
  return r;
}

/** Freshness of the indexer, from the oldest stream checkpoint. */
async function indexerAgeSeconds(c: AppContext): Promise<number | null> {
  const rows = await c.db.db.select({ at: checkpoints.updatedAt }).from(checkpoints);
  if (rows.length === 0) return null;
  const oldest = Math.min(...rows.map((r) => r.at.getTime()));
  return Math.max(0, Math.floor((c.now().getTime() - oldest) / 1000));
}

export async function buildPublicInvoice(
  c: AppContext,
  row: InvRow,
): Promise<z.infer<typeof publicInvoice>> {
  const now = c.now();
  const age = await indexerAgeSeconds(c);
  let stale = age === null || age > 60;
  let verification: z.infer<typeof publicInvoice>["verification"] = "NOT_REGISTERED";
  let phase = row.phase;
  let openMaskOk = false;
  const options: z.infer<typeof chainOption>[] = [];
  const chains = (
    await c.db.db.select().from(invoiceChains).where(eq(invoiceChains.invoiceId, row.id))
  ).sort(
    (a, b) =>
      (PAYMENT_CHAINS.find((p) => p.id === Number(a.chainId))?.index ?? 0) -
      (PAYMENT_CHAINS.find((p) => p.id === Number(b.chainId))?.index ?? 0),
  );

  if (row.lifecycle === "REGISTERED" && row.onchainId) {
    try {
      const chain = await readOnchainInvoice(c, row.onchainId as Hex);
      phase = chain.phase;
      const sameTerms =
        chain.termsHash.toLowerCase() === (row.termsHash ?? "").toLowerCase() &&
        chain.terms.amount.toString() === row.amountRaw &&
        Number(chain.terms.expiresAt) === Math.floor(row.expiresAt.getTime() / 1000) &&
        Number(chain.terms.chainMask) === row.chainMask &&
        chain.terms.merchant.toLowerCase() === row.merchant &&
        chain.terms.baseRecipient.toLowerCase() ===
          (row.recipientBase ?? "0x0000000000000000000000000000000000000000") &&
        chain.terms.unichainRecipient.toLowerCase() ===
          (row.recipientUnichain ?? "0x0000000000000000000000000000000000000000");
      verification = chain.phase === 0 ? "NOT_REGISTERED" : sameTerms ? "MATCH" : "MISMATCH";
      let allLocalOpen = true;
      for (const ch of chains) {
        const def = PAYMENT_CHAINS.find((p) => p.id === Number(ch.chainId))!;
        const mc = manifestChain(c.manifest, def.id)!;
        let localPhase = 0;
        try {
          const lp = await readLocalPhase(c, def, row.onchainId as Hex);
          localPhase = lp.phase;
          if (lp.phase !== 2 || lp.termsHash.toLowerCase() !== (row.termsHash ?? "").toLowerCase())
            allLocalOpen = false;
        } catch {
          allLocalOpen = false;
          stale = true;
        }
        options.push({
          chainId: def.id,
          name: def.name,
          nativeSymbol: def.nativeSymbol,
          token: { address: mc.token.address.toLowerCase(), symbol: "USDC", decimals: 6 },
          escrow: mc.escrow.address.toLowerCase(),
          recipient: ch.recipient,
          localPhase,
          explorer: def.explorer,
        });
      }
      openMaskOk = allLocalOpen;
    } catch {
      verification = "UNAVAILABLE";
      stale = true;
    }
  } else {
    for (const ch of chains) {
      const def = PAYMENT_CHAINS.find((p) => p.id === Number(ch.chainId))!;
      const mc = manifestChain(c.manifest, def.id)!;
      options.push({
        chainId: def.id,
        name: def.name,
        nativeSymbol: def.nativeSymbol,
        token: { address: mc.token.address.toLowerCase(), symbol: "USDC", decimals: 6 },
        escrow: mc.escrow.address.toLowerCase(),
        recipient: ch.recipient,
        localPhase: 0,
        explorer: def.explorer,
      });
    }
  }

  // A committed invoice is PAID only once a release is confirmed on the destination network.
  const releaseApplied = row.onchainId
    ? (
        await c.db.db
          .select({ r: deposits.releasedConfirmedRaw, d: deposits.decision })
          .from(deposits)
          .where(eq(deposits.invoiceOnchainId, row.onchainId))
      ).some((d) => d.d === 1 && BigInt(d.r) > 0n)
    : false;
  const facts = {
    phase,
    chainMask: row.chainMask,
    openAckMask: openMaskOk ? row.chainMask : row.openAckMask,
    expiresAt: BigInt(Math.floor(row.expiresAt.getTime() / 1000)),
    nowSeconds: BigInt(Math.floor(now.getTime() / 1000)),
    releaseApplied,
    releasePending: false,
    refundsPending: 0,
  };
  const status =
    row.lifecycle === "DRAFT"
      ? "DRAFT"
      : verification === "UNAVAILABLE"
        ? "UNKNOWN"
        : invoiceDisplayStatus(facts);
  // Payment is offered only when the chain itself shows an open invoice whose terms equal ours.
  const payable =
    verification === "MATCH" && openMaskOk && isPayable({ ...facts, openAckMask: row.chainMask });
  return {
    publicId: row.publicId,
    reference: row.reference,
    title: row.title,
    merchantDisplayName: row.merchantDisplayName,
    amountRaw: row.amountRaw,
    amountFormatted: `${formatUsdc(BigInt(row.amountRaw))} USDC`,
    expiresAt: row.expiresAt.toISOString(),
    note: row.note,
    phase,
    displayStatus: status,
    chainOptions: options,
    termsHash: row.termsHash,
    coordinator: coordinatorAddress(c.manifest).toLowerCase(),
    payable,
    verification,
    stale,
    asOf: now.toISOString(),
    faucets: { circleUsdc: FAUCETS.circleUsdc },
  };
}

const publicDeposit = z.object({
  depositId: hash32,
  chainId: z.number(),
  chainName: z.string(),
  payer: addressSchema,
  amountRaw: rawAmount,
  amountFormatted: z.string(),
  depositedAt: isoDate,
  status: z.string(),
  decision: z.string(),
  reason: z.string(),
  reasonLabel: z.string(),
  releaseAmountRaw: rawAmount,
  refundAmountRaw: rawAmount,
  releasedConfirmedRaw: rawAmount,
  refundedConfirmedRaw: rawAmount,
  remainingEscrowRaw: rawAmount,
  sourceTx: z.object({ hash: hash32, explorerUrl: z.string() }),
  decisionTx: z.object({ hash: hash32, explorerUrl: z.string() }).nullable(),
  releaseTx: z.object({ hash: hash32, explorerUrl: z.string() }).nullable(),
  refundTx: z.object({ hash: hash32, explorerUrl: z.string() }).nullable(),
  /** The invoice's current status; lets a payer see "already paid" without any private data. */
  invoiceStatus: z.string(),
  asOf: isoDate,
});

async function loadPublicDeposit(c: AppContext, row: InvRow, depositId: string) {
  const d = (
    await c.db.db
      .select()
      .from(deposits)
      .where(
        and(
          eq(deposits.depositId, depositId.toLowerCase()),
          eq(deposits.invoiceOnchainId, row.onchainId ?? "none"),
        ),
      )
      .limit(1)
  )[0];
  if (!d) throw notFound("No deposit with this id was found for this invoice.");
  const ops = await c.db.db.select().from(operations).where(eq(operations.depositId, d.depositId));
  const rel = ops.find((o) => o.kind === 4 && o.appliedResult === 1 && o.appliedTx);
  const ref = ops.find((o) => o.kind === 5 && o.appliedResult === 1 && o.appliedTx);
  return { d, rel, ref };
}

function toPublicDeposit(
  c: AppContext,
  row: InvRow,
  x: Awaited<ReturnType<typeof loadPublicDeposit>>,
  invoiceStatus: string,
): z.infer<typeof publicDeposit> {
  const { d, rel, ref } = x;
  const cid = Number(d.chainId);
  const remaining =
    BigInt(d.receivedRaw) - BigInt(d.releasedConfirmedRaw) - BigInt(d.refundedConfirmedRaw);
  const dec = d.decision === 1 ? "ACCEPT" : d.decision === 2 ? "REFUND" : "NONE";
  return {
    depositId: d.depositId as Hex,
    chainId: cid,
    chainName: chainLabel(cid),
    payer: d.payer,
    amountRaw: d.receivedRaw,
    amountFormatted: `${formatUsdc(BigInt(d.receivedRaw))} USDC`,
    depositedAt: d.depositedAt.toISOString(),
    status: d.status,
    decision: dec,
    reason: REASON_NAMES[d.reason] ?? "None",
    reasonLabel:
      d.decision === 0
        ? "Waiting for Reactive to decide"
        : d.decision === 1
          ? "This deposit settled the invoice"
          : d.reason === 2
            ? "Another deposit settled this invoice first"
            : d.reason === 3
              ? "The amount was less than the invoice total"
              : d.reason === 4
                ? "It reached the settlement coordinator after the invoice expired"
                : d.reason === 5
                  ? "The merchant cancelled the invoice"
                  : "Not accepted",
    releaseAmountRaw: d.releaseAmountRaw,
    refundAmountRaw: d.refundAmountRaw,
    releasedConfirmedRaw: d.releasedConfirmedRaw,
    refundedConfirmedRaw: d.refundedConfirmedRaw,
    remainingEscrowRaw: remaining.toString(),
    sourceTx: { hash: d.sourceTx as Hex, explorerUrl: explorerRef(cid, d.sourceTx) },
    decisionTx: d.decisionTx
      ? { hash: d.decisionTx as Hex, explorerUrl: explorerRef(5318007, d.decisionTx) }
      : null,
    releaseTx: rel?.appliedTx
      ? { hash: rel.appliedTx as Hex, explorerUrl: explorerRef(cid, rel.appliedTx) }
      : null,
    refundTx: ref?.appliedTx
      ? { hash: ref.appliedTx as Hex, explorerUrl: explorerRef(cid, ref.appliedTx) }
      : null,
    invoiceStatus,
    asOf: c.now().toISOString(),
  };
}

const healthChain = z.object({
  chainId: z.number(),
  name: z.string(),
  status: z.enum(["healthy", "degraded", "critical", "unknown"]),
  reasons: z.array(z.string()),
  sampledAt: isoDate.nullable(),
  headBlock: z.string().nullable(),
  headAgeSeconds: z.number().nullable(),
  rpcLatencyMs: z.number().nullable(),
  contract: z.string(),
  nativeBalanceWei: z.string().nullable(),
  reservesWei: z.string().nullable(),
  debtWei: z.string().nullable(),
  estimatedOperations: z.number().nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
});

export function registerPublicRoutes(app: FastifyInstance, ctx: AppContext): void {
  const limit = (
    c: AppContext,
    req: { ip: string },
    kind: "publicRead" | "publicPrepare" | "publicReconcile",
  ) => c.limiter.hit(`${kind}:${req.ip}`, LIMITS[kind].limit, LIMITS[kind].window);

  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/invoices/{publicId}",
    summary: "Minimal public invoice terms with a fresh chain verification",
    tags: ["Public"],
    auth: "public",
    params: publicId,
    response: publicInvoice,
    handler: async ({ app: c, req, params }) => {
      await limit(c, req, "publicRead");
      const row = await loadByPublicId(c, params.publicId);
      return { status: 200, data: await buildPublicInvoice(c, row) };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/public/invoices/{publicId}/payment-transaction",
    summary: "Unsigned approval and deposit transactions for a payer to sign",
    tags: ["Public"],
    auth: "public",
    params: publicId,
    body: z.object({ chainId: chainIdSchema, payer: addressSchema, amountRaw: rawAmount }),
    status: 200,
    response: z.object({
      chainId: z.number(),
      amountRaw: rawAmount,
      balanceRaw: rawAmount,
      allowanceRaw: rawAmount,
      needsApproval: z.boolean(),
      steps: z.array(
        z.object({
          type: z.enum(["approve", "deposit"]),
          to: addressSchema,
          data: z.string(),
          value: z.literal("0"),
          simulated: z.enum(["OK", "FAILED", "REQUIRES_APPROVAL", "SKIPPED"]),
          simulationNote: z.string().nullable(),
        }),
      ),
      warnings: z.array(z.string()),
      outcomePreview: z.enum(["EXACT", "PARTIAL", "EXCESS"]),
    }),
    handler: async ({ app: c, req, params, body }) => {
      await limit(c, req, "publicPrepare");
      const row = await loadByPublicId(c, params.publicId);
      const view = await buildPublicInvoice(c, row);
      if (!view.payable) throw badRequest("This invoice is not accepting payments right now.");
      const opt = view.chainOptions.find((o) => o.chainId === body.chainId);
      if (!opt)
        throw badRequest("Choose one of the networks offered for this invoice.", {
          chainId: "Unsupported network for this invoice.",
        });
      if (!isAddress(body.payer))
        throw badRequest("Enter a valid wallet address.", { payer: "Invalid address." });
      const amount = parseRaw(body.amountRaw);
      if (amount === null || amount < MIN_DEPOSIT_RAW || amount > MAX_DEPOSIT_RAW)
        throw badRequest("The deposit amount is out of range.", {
          amountRaw: "Enter an amount from 0.000001 to 100,000 USDC.",
        });
      const client = clientFor(c, body.chainId);
      const payer = body.payer as Address;
      const token = opt.token.address as Address;
      const escrow = opt.escrow as Address;
      const [balance, allowance] = await Promise.all([
        client.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [payer],
        }),
        client.readContract({
          address: token,
          abi: erc20Abi,
          functionName: "allowance",
          args: [payer, escrow],
        }),
      ]);
      const needsApproval = allowance < amount;
      const steps: {
        type: "approve" | "deposit";
        to: string;
        data: string;
        value: "0";
        simulated: "OK" | "FAILED" | "REQUIRES_APPROVAL" | "SKIPPED";
        simulationNote: string | null;
      }[] = [];
      const warnings: string[] = [];
      if (balance < amount) warnings.push("INSUFFICIENT_TOKEN_BALANCE");
      const due = BigInt(row.amountRaw);
      if (amount < due) warnings.push("PARTIAL_AMOUNT_RETURNED_IN_FULL");
      if (amount > due) warnings.push("EXCESS_RETURNED");

      if (needsApproval) {
        steps.push({
          type: "approve",
          to: token,
          data: approveCalldata(escrow, amount),
          value: "0",
          simulated: "SKIPPED",
          simulationNote: null,
        });
      }
      const depositData = depositCalldata(row.onchainId as Hex, amount, row.termsHash as Hex);
      let sim: "OK" | "FAILED" | "REQUIRES_APPROVAL" = "REQUIRES_APPROVAL";
      let note: string | null = "Simulated after the approval is confirmed.";
      if (!needsApproval) {
        try {
          await client.simulateContract({
            address: escrow,
            abi: invoiceEscrowAbi,
            functionName: "deposit",
            args: [row.onchainId as Hex, amount, row.termsHash as Hex],
            account: payer,
          });
          sim = "OK";
          note = null;
        } catch (e) {
          sim = "FAILED";
          note = e instanceof Error ? e.message.split("\n")[0]!.slice(0, 160) : "Simulation failed";
          warnings.push("DEPOSIT_SIMULATION_FAILED");
        }
      }
      steps.push({
        type: "deposit",
        to: escrow,
        data: depositData,
        value: "0",
        simulated: sim,
        simulationNote: note,
      });
      return {
        status: 200,
        data: {
          chainId: body.chainId,
          amountRaw: amount.toString(),
          balanceRaw: balance.toString(),
          allowanceRaw: allowance.toString(),
          needsApproval,
          steps,
          warnings,
          outcomePreview:
            amount === due
              ? ("EXACT" as const)
              : amount < due
                ? ("PARTIAL" as const)
                : ("EXCESS" as const),
        },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/public/invoices/{publicId}/transaction-hint",
    summary:
      "Report a deposit transaction hash so the page can reconcile it; never marks anything paid",
    tags: ["Public"],
    auth: "public",
    params: publicId,
    body: z.object({ chainId: chainIdSchema, txHash: hash32 }),
    status: 202,
    response: z.object({
      onChain: z.enum(["FOUND", "NOT_FOUND", "REVERTED", "NOT_FOR_THIS_INVOICE"]),
      indexed: z.boolean(),
      depositId: hash32.nullable(),
    }),
    handler: async ({ app: c, req, params, body }) => {
      await limit(c, req, "publicReconcile");
      const row = await loadByPublicId(c, params.publicId);
      if (!PAYMENT_CHAINS.some((p) => p.id === body.chainId))
        throw badRequest("Unsupported network", { chainId: "Unsupported network." });
      const mc = manifestChain(c.manifest, body.chainId)!;
      const receipt = await clientFor(c, body.chainId)
        .getTransactionReceipt({ hash: body.txHash as Hex })
        .catch(() => null);
      if (!receipt)
        return {
          status: 202,
          data: { onChain: "NOT_FOUND" as const, indexed: false, depositId: null },
        };
      if (receipt.status !== "success")
        return {
          status: 202,
          data: { onChain: "REVERTED" as const, indexed: false, depositId: null },
        };
      const { DEPOSIT_RECEIVED_TOPIC } = await import("@tallyback/shared");
      const log = receipt.logs.find(
        (l) =>
          l.address.toLowerCase() === mc.escrow.address.toLowerCase() &&
          l.topics[0] === DEPOSIT_RECEIVED_TOPIC &&
          l.topics[1]?.toLowerCase() === (row.onchainId ?? "").toLowerCase(),
      );
      if (!log)
        return {
          status: 202,
          data: { onChain: "NOT_FOR_THIS_INVOICE" as const, indexed: false, depositId: null },
        };
      const depositId = log.topics[2] as Hex;
      const indexed = !!(
        await c.db.db
          .select({ id: deposits.depositId })
          .from(deposits)
          .where(eq(deposits.depositId, depositId.toLowerCase()))
          .limit(1)
      )[0];
      return { status: 202, data: { onChain: "FOUND" as const, indexed, depositId } };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/invoices/{publicId}/deposits/{depositId}",
    summary: "Public on-chain facts about one deposit (no private data)",
    tags: ["Public"],
    auth: "public",
    params: publicId.extend({ depositId: hash32 }),
    response: publicDeposit,
    handler: async ({ app: c, req, params }) => {
      await limit(c, req, "publicRead");
      const row = await loadByPublicId(c, params.publicId);
      const x = await loadPublicDeposit(c, row, params.depositId);
      const status = invoiceDisplayStatus({
        phase: row.phase,
        chainMask: row.chainMask,
        openAckMask: row.openAckMask,
        expiresAt: BigInt(Math.floor(row.expiresAt.getTime() / 1000)),
        nowSeconds: BigInt(Math.floor(c.now().getTime() / 1000)),
        releaseApplied: !!x.rel,
        releasePending: false,
        refundsPending: 0,
      });
      return { status: 200, data: toPublicDeposit(c, row, x, status) };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/invoices/{publicId}/deposits/{depositId}/receipt",
    summary: "Receipt document (PDF) generated from verified chain records",
    tags: ["Public"],
    auth: "public",
    params: publicId.extend({ depositId: hash32 }),
    response: z.unknown(),
    handler: async ({ app: c, req, reply, params }) => {
      await limit(c, req, "publicRead");
      const row = await loadByPublicId(c, params.publicId);
      const x = await loadPublicDeposit(c, row, params.depositId);
      const dv = toPublicDeposit(c, row, x, "");
      const pending =
        dv.status === "ESCROWED" ||
        dv.status === "ACCEPTED_SETTLING" ||
        dv.status === "REFUND_AUTHORIZED";
      const chains = await c.db.db
        .select()
        .from(invoiceChains)
        .where(eq(invoiceChains.invoiceId, row.id));
      const lines: PdfLine[] = [
        { text: `Payment receipt: ${row.reference}`, bold: true, size: 18, gap: 4 },
        {
          text: pending
            ? "Status: PENDING. Funds have not reached their final destination yet."
            : `Status: ${dv.status}`,
          bold: true,
          gap: 8,
        },
        { text: `Invoice id: ${row.onchainId}` },
        { text: `Merchant: ${row.merchantDisplayName ?? row.merchant}` },
        ...chains.map((ch) => ({
          text: `Merchant receiving wallet on ${chainLabel(Number(ch.chainId))}: ${ch.recipient}`,
        })),
        { text: "", gap: 4 },
        { text: `Amount due: ${formatUsdc(BigInt(row.amountRaw))} USDC`, bold: true },
        { text: `Deposit: ${dv.amountFormatted} on ${dv.chainName}` },
        { text: `Token: USDC (6 decimals)` },
        { text: `Sender and refund address: ${dv.payer}`, gap: 4 },
        { text: `Coordinator decision: ${dv.decision} (${dv.reasonLabel})` },
        {
          text: `Released to merchant (confirmed): ${formatUsdc(BigInt(dv.releasedConfirmedRaw))} USDC`,
        },
        {
          text: `Returned to sender (confirmed): ${formatUsdc(BigInt(dv.refundedConfirmedRaw))} USDC`,
        },
        { text: `Remaining in escrow: ${formatUsdc(BigInt(dv.remainingEscrowRaw))} USDC`, gap: 6 },
        { text: `Deposit transaction: ${dv.sourceTx.hash}` },
        { text: `Deposit time (origin chain, UTC): ${dv.depositedAt}` },
        ...(dv.decisionTx
          ? [{ text: `Decision transaction (Reactive Lasna): ${dv.decisionTx.hash}` }]
          : []),
        ...(dv.releaseTx ? [{ text: `Release transaction: ${dv.releaseTx.hash}` }] : []),
        ...(dv.refundTx ? [{ text: `Refund transaction: ${dv.refundTx.hash}` }] : []),
        { text: "", gap: 6 },
        {
          text: `Generated from on-chain records as of ${c.now().toISOString()} (UTC). No guarantee is made beyond those records.`,
        },
        {
          text: "Testnet only. These tokens have no monetary value. Network fees are not refunded.",
          bold: true,
        },
      ];
      const bytes = await renderDocument(
        `Receipt ${row.reference}`,
        lines,
        "TESTNET - NO MONETARY VALUE",
      );
      reply
        .header("content-type", "application/pdf")
        .header(
          "content-disposition",
          `attachment; filename="receipt-${params.depositId.slice(2, 10)}.pdf"`,
        )
        .header("cache-control", "no-store")
        .send(Buffer.from(bytes));
      return { data: null, raw: true };
    },
  });

  // Server-sent events: read-only status, bounded connections.
  let open = 0;
  const perIp = new Map<string, number>();
  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/invoices/{publicId}/events",
    summary: "Read-only status stream (server-sent events)",
    tags: ["Public"],
    auth: "public",
    params: publicId,
    response: z.unknown(),
    handler: async ({ app: c, req, reply, params }) => {
      await limit(c, req, "publicRead");
      const row = await loadByPublicId(c, params.publicId);
      const ipCount = perIp.get(req.ip) ?? 0;
      if (open >= 200 || ipCount >= 3)
        throw badRequest("Too many open status streams. Use polling instead.");
      open++;
      perIp.set(req.ip, ipCount + 1);
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      let last = "";
      const tick = async () => {
        try {
          const fresh = (
            await c.db.db.select().from(invoices).where(eq(invoices.id, row.id)).limit(1)
          )[0]!;
          const deps = await c.db.db
            .select({ id: deposits.depositId, st: deposits.status })
            .from(deposits)
            .where(eq(deposits.invoiceOnchainId, fresh.onchainId ?? "none"));
          const payload = JSON.stringify({
            phase: fresh.phase,
            openAckMask: fresh.openAckMask,
            deposits: deps
              .map((d) => ({ id: d.id, status: d.st }))
              .sort((a, b) => a.id.localeCompare(b.id)),
            asOf: c.now().toISOString(),
          });
          const key = payload.replace(/"asOf":"[^"]*"/, "");
          if (key !== last) {
            last = key;
            reply.raw.write(`event: status\ndata: ${payload}\n\n`);
          } else reply.raw.write(": keepalive\n\n");
        } catch {
          reply.raw.write("event: error\ndata: {}\n\n");
        }
      };
      await tick();
      const timer = setInterval(() => void tick(), 3000);
      const stop = setTimeout(() => reply.raw.end(), 15 * 60_000);
      req.raw.on("close", () => {
        clearInterval(timer);
        clearTimeout(stop);
        open--;
        perIp.set(req.ip, Math.max(0, (perIp.get(req.ip) ?? 1) - 1));
      });
      return { data: null, raw: true };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/deployment",
    summary:
      "Deployed contract addresses, limits and verification status (from the deployment manifest)",
    tags: ["Public"],
    auth: "public",
    response: z.object({
      kind: z.enum(["testnet", "isolated-test"]),
      deploymentId: z.string(),
      sourceCommit: z.string(),
      generatedAt: isoDate,
      environment: z.literal("testnet"),
      contracts: z.array(
        z.object({
          role: z.string(),
          chainId: z.number(),
          network: z.string(),
          address: addressSchema,
          deployTx: hash32,
          deployBlock: z.number(),
          explorerAddressUrl: z.string(),
          explorerTxUrl: z.string(),
          verification: z.object({
            status: z.string(),
            verifier: z.string().nullable(),
            url: z.string().nullable(),
            checkedAt: isoDate,
            note: z.string().nullable(),
          }),
        }),
      ),
      limits: z.object({
        minDurationSeconds: z.number(),
        maxDurationSeconds: z.number(),
        maxActiveInvoices: z.number(),
        maxRegistrationsPerDay: z.number(),
        maxDepositsPerInvoicePerChain: z.number(),
        maxLiabilityRawPerChain: rawAmount,
      }),
      cron: z.object({ interval: z.string(), topic0: hash32 }),
      callbackProxies: z.array(z.object({ chainId: z.number(), address: addressSchema })),
      tokens: z.array(
        z.object({
          chainId: z.number(),
          address: addressSchema,
          symbol: z.string(),
          decimals: z.number(),
        }),
      ),
      compiler: z.object({
        solc: z.string(),
        evmVersion: z.string(),
        optimizerRuns: z.number(),
        viaIR: z.boolean(),
      }),
    }),
    handler: async ({ app: c, req }) => {
      await limit(c, req, "publicRead");
      const m = c.manifest;
      const rec = (
        role: string,
        chainId: number,
        network: string,
        k: typeof m.lasna.coordinator,
        explorer: string,
      ) => ({
        role,
        chainId,
        network,
        address: k.address.toLowerCase(),
        deployTx: k.deployTx,
        deployBlock: k.deployBlock,
        explorerAddressUrl: `${explorer}/address/${k.address}`,
        explorerTxUrl: `${explorer}/tx/${k.deployTx}`,
        verification: k.verification,
      });
      return {
        data: {
          kind: m.kind,
          deploymentId: m.deploymentId,
          sourceCommit: m.sourceCommit,
          generatedAt: m.generatedAt,
          environment: m.environment,
          contracts: [
            rec(
              "InvoiceCoordinator",
              5318007,
              "Reactive Lasna",
              m.lasna.coordinator,
              m.lasna.explorer,
            ),
            rec("InvoiceEscrow", m.base.chainId, m.base.name, m.base.escrow, m.base.explorer),
            rec(
              "InvoiceEscrow",
              m.unichain.chainId,
              m.unichain.name,
              m.unichain.escrow,
              m.unichain.explorer,
            ),
          ],
          limits: {
            minDurationSeconds: m.lasna.limits.minDurationSeconds,
            maxDurationSeconds: m.lasna.limits.maxDurationSeconds,
            maxActiveInvoices: m.lasna.limits.maxActiveInvoices,
            maxRegistrationsPerDay: m.lasna.limits.maxRegistrationsPerDay,
            maxDepositsPerInvoicePerChain: m.base.limits.maxDepositsPerInvoice,
            maxLiabilityRawPerChain: m.base.limits.maxLiabilityRaw,
          },
          cron: { interval: m.lasna.cron.interval, topic0: m.lasna.cron.topic0 },
          callbackProxies: [
            { chainId: m.base.chainId, address: m.base.callbackProxy.toLowerCase() },
            { chainId: m.unichain.chainId, address: m.unichain.callbackProxy.toLowerCase() },
          ],
          tokens: [
            {
              chainId: m.base.chainId,
              address: m.base.token.address.toLowerCase(),
              symbol: "USDC",
              decimals: 6,
            },
            {
              chainId: m.unichain.chainId,
              address: m.unichain.token.address.toLowerCase(),
              symbol: "USDC",
              decimals: 6,
            },
          ],
          compiler: m.compiler,
        },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/health",
    summary: "Chain freshness, subscriptions, reserves, debt and known incidents",
    tags: ["Public"],
    auth: "public",
    response: z.object({
      overall: z.enum(["healthy", "degraded", "critical", "unknown"]),
      chains: z.array(healthChain),
      indexer: z.object({ lagSeconds: z.number().nullable(), streams: z.number() }),
      openIncidents: z.number(),
      deployment: z.object({ id: z.string(), kind: z.string(), sourceCommit: z.string() }),
      asOf: isoDate,
    }),
    handler: async ({ app: c, req }) => {
      await limit(c, req, "publicRead");
      const out: z.infer<typeof healthChain>[] = [];
      const defs: { id: number; name: string }[] = [
        { id: 5318007, name: "Reactive Lasna" },
        ...PAYMENT_CHAINS.map((p) => ({ id: p.id, name: p.name })),
      ];
      for (const d of defs) {
        const snap = (
          await c.db.db
            .select()
            .from(healthSnapshots)
            .where(eq(healthSnapshots.chainId, BigInt(d.id)))
            .orderBy(desc(healthSnapshots.sampledAt))
            .limit(1)
        )[0];
        out.push(
          evaluateHealth(
            d,
            snap
              ? { ok: snap.ok, data: snap.data as Record<string, unknown>, at: snap.sampledAt }
              : null,
            c.now(),
          ),
        );
      }
      const rank = { healthy: 0, degraded: 1, unknown: 2, critical: 3 } as const;
      let overall = out.reduce<"healthy" | "degraded" | "critical" | "unknown">(
        (a, s) => (rank[s.status] > rank[a] ? s.status : a),
        "healthy",
      );
      const incidents = Number(
        (
          await c.db.db
            .select({ n: sql<number>`count(*)` })
            .from(projectionConflicts)
            .where(eq(projectionConflicts.status, "OPEN"))
        )[0]!.n,
      );
      const streams = (await c.db.db.select().from(checkpoints)).length;
      const lagSeconds = await indexerAgeSeconds(c);
      if (incidents > 0) overall = "critical";
      else if (overall !== "critical" && (lagSeconds === null || streams < defs.length))
        overall = "unknown";
      else if (overall === "healthy" && lagSeconds !== null && lagSeconds > 60)
        overall = "degraded";
      return {
        data: {
          overall,
          chains: out,
          indexer: { lagSeconds, streams },
          openIncidents: incidents,
          deployment: {
            id: c.manifest.deploymentId,
            kind: c.manifest.kind,
            sourceCommit: c.manifest.sourceCommit,
          },
          asOf: c.now().toISOString(),
        },
      };
    },
  });

  const run = z.object({
    runId: z.string(),
    scenario: z.string(),
    status: z.string(),
    commitSha: z.string(),
    deploymentId: z.string(),
    startedAt: isoDate,
    endedAt: isoDate.nullable(),
    conditions: z.unknown(),
    links: z.unknown(),
    measurements: z.unknown(),
    failures: z.unknown(),
  });
  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/proof",
    summary: "Recorded verified runs",
    tags: ["Public"],
    auth: "public",
    response: z.array(run),
    handler: async ({ app: c, req }) => {
      await limit(c, req, "publicRead");
      const rows = await c.db.db
        .select()
        .from(evidenceRuns)
        .orderBy(desc(evidenceRuns.startedAt))
        .limit(200);
      return { data: rows.map(toRun) };
    },
  });
  defineRoute(app, ctx, {
    method: "GET",
    path: "/public/proof/{runId}",
    summary: "One recorded run with its full transaction trace",
    tags: ["Public"],
    auth: "public",
    params: z.object({ runId: z.string().regex(/^[A-Za-z0-9_.-]{3,80}$/) }),
    response: z.object({ run, record: z.unknown() }),
    handler: async ({ app: c, req, params }) => {
      await limit(c, req, "publicRead");
      const r = (
        await c.db.db
          .select()
          .from(evidenceRuns)
          .where(eq(evidenceRuns.runId, params.runId))
          .limit(1)
      )[0];
      if (!r) throw notFound("No recorded run has this id.");
      return { data: { run: toRun(r), record: r.record } };
    },
  });
  void Readable;
}

function toRun(r: typeof evidenceRuns.$inferSelect) {
  return {
    runId: r.runId,
    scenario: r.scenario,
    status: r.status,
    commitSha: r.commitSha,
    deploymentId: r.deploymentId,
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt?.toISOString() ?? null,
    conditions: r.conditions,
    links: r.links,
    measurements: r.measurements,
    failures: r.failures,
  };
}

/** Pure health evaluation. Missing data is `unknown`, never green. Thresholds: warn <10 operations, critical <3 or any debt. */
export function evaluateHealth(
  def: { id: number; name: string },
  snap: { ok: boolean; data: Record<string, unknown>; at: Date } | null,
  now: Date,
): z.infer<typeof healthChain> {
  const base = {
    chainId: def.id,
    name: def.name,
    contract: "",
    sampledAt: null as string | null,
    headBlock: null as string | null,
    headAgeSeconds: null as number | null,
    rpcLatencyMs: null as number | null,
    nativeBalanceWei: null as string | null,
    reservesWei: null as string | null,
    debtWei: null as string | null,
    estimatedOperations: null as number | null,
    details: null as Record<string, unknown> | null,
  };
  if (!snap)
    return { ...base, status: "unknown", reasons: ["No health sample has been recorded yet."] };
  const d = snap.data as Record<string, unknown> & {
    coordinator?: Record<string, unknown>;
    escrow?: Record<string, unknown>;
  };
  const ageMs = now.getTime() - snap.at.getTime();
  const reasons: string[] = [];
  const out = {
    ...base,
    contract: String(d.contract ?? ""),
    sampledAt: snap.at.toISOString(),
    headBlock: (d.headBlock as string | null) ?? null,
    headAgeSeconds: (d.headAgeSeconds as number | null) ?? null,
    rpcLatencyMs: (d.rpcLatencyMs as number | null) ?? null,
    nativeBalanceWei: (d.nativeBalanceWei as string | null) ?? null,
    reservesWei: (d.reservesWei as string | null) ?? null,
    debtWei: (d.debtWei as string | null) ?? null,
    details: (d.coordinator ?? d.escrow ?? null) as Record<string, unknown> | null,
  };
  if (ageMs > 120_000)
    return {
      ...out,
      status: "unknown",
      reasons: [`The last sample is ${Math.round(ageMs / 1000)}s old.`],
    };
  if (!snap.ok)
    return {
      ...out,
      status: "unknown",
      reasons: [`The chain could not be read: ${String(d.error ?? "RPC error")}`],
    };

  let status: "healthy" | "degraded" | "critical" | "unknown" = "healthy";
  const rank = { healthy: 0, degraded: 1, unknown: 2, critical: 3 } as const;
  const bump = (s: "degraded" | "critical" | "unknown", why: string) => {
    reasons.push(why);
    if (rank[s] > rank[status]) status = s;
  };
  if (d.debtWei === null || d.debtWei === undefined) bump("unknown", "Debt could not be read.");
  const debt = d.debtWei ? BigInt(d.debtWei as string) : null;
  if (debt !== null && debt > 0n)
    bump("critical", "Debt is outstanding: callbacks and reactions stop until it is covered.");
  let est: number | null = null;
  try {
    const funds =
      BigInt((d.nativeBalanceWei as string) ?? "0") + BigInt((d.reservesWei as string) ?? "0");
    const price = d.gasPriceWei ? BigInt(d.gasPriceWei as string) : null;
    const coeff = d.coeffPer1000 ? BigInt(d.coeffPer1000 as string) : null;
    const extra = d.extraGas ? BigInt(d.extraGas as string) : null;
    if (price && coeff && extra) {
      const perOp = (price * coeff * (350_000n + extra)) / 1000n;
      est = perOp > 0n ? Number(funds / perOp) : null;
    }
  } catch {
    est = null;
  }
  out.estimatedOperations = est;
  if (est !== null) {
    if (est < 3) bump("critical", `Funds cover about ${est} more operations.`);
    else if (est < 10) bump("degraded", `Funds cover about ${est} more operations.`);
  } else bump("unknown", "Funding runway could not be estimated.");
  if (d.coordinator) {
    const co = d.coordinator as Record<string, unknown>;
    if (co.incidentFlagged) bump("critical", "The coordinator flagged an incident.");
    if (co.intakePaused) bump("degraded", "New registrations are paused.");
    if (co.subscriptions === "missing")
      bump("critical", "Expected event subscriptions are missing.");
    if (co.subscriptions !== "confirmed" && co.subscriptions !== "missing")
      bump("unknown", "Subscriptions could not be confirmed.");
    const lastCron = Number(co.lastCronAt ?? 0);
    if (co.cronEnabled && lastCron > 0 && now.getTime() / 1000 - lastCron > 1800)
      bump("degraded", "The last cron wakeup is more than 30 minutes old.");
    if (co.cronEnabled && lastCron === 0) reasons.push("No cron wakeup has been processed yet.");
    if (co.cronEnabled === false && typeof co.keeperAddress === "string") {
      reasons.push(
        "Cron wakeups are off; a keeper wallet calls processDue whenever expiries, closes or retries are due.",
      );
      const kb = typeof co.keeperBalanceWei === "string" ? BigInt(co.keeperBalanceWei) : null;
      if (kb === null) bump("unknown", "The keeper wallet's balance could not be read.");
      else if (kb < 100_000_000_000_000_000n)
        bump(
          "degraded",
          "The keeper wallet holds less than 0.1 lREACT, so due expiries and retries wait until it is funded.",
        );
    } else if (co.cronEnabled === false)
      reasons.push(
        "Cron wakeups are off: automatic retries and closes run when someone calls processDue.",
      );
  }
  if (d.escrow) {
    const es = d.escrow as Record<string, unknown>;
    if (es.intakePaused) bump("degraded", "New deposits are paused on this chain.");
    if (
      BigInt((es.tokenBalanceRaw as string) ?? "0") <
      BigInt((es.totalLiabilityRaw as string) ?? "0")
    )
      bump("critical", "Token balance is below recorded liabilities.");
  }
  if ((d.headAgeSeconds as number | null) !== null && (d.headAgeSeconds as number) > 300)
    bump("degraded", "The node's latest block is more than five minutes old.");
  return { ...out, status, reasons };
}
