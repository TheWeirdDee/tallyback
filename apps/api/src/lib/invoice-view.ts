import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  deposits,
  invoiceChains,
  invoiceItems,
  invoices,
  operations,
  type Db,
} from "@tallyback/database";
import {
  INVOICE_PHASE_NAMES,
  formatUsdc,
  invoiceDisplayStatus,
  isPayable,
  paymentChainById,
  type InvoiceDisplayStatus,
} from "@tallyback/shared";
import type { ApiEnv } from "../config";
import { addressSchema, hash32, isoDate, rawAmount, uuid } from "./schemas";

export const itemSchema = z.object({
  label: z.string().trim().min(1).max(140),
  quantity: z
    .string()
    .regex(/^\d{1,9}(\.\d{1,6})?$/, "Quantity must be a decimal with at most six decimals."),
  unitAmountRaw: rawAmount,
});

export const chainStateSchema = z.object({
  chainId: z.number(),
  escrow: z.string(),
  token: z.string(),
  recipient: z.string(),
  prepareState: z.string(),
  openState: z.string(),
  closeState: z.string(),
});

export const invoiceViewSchema = z.object({
  id: uuid,
  publicId: z.string(),
  publicUrlPath: z.string(),
  invoiceId: hash32.nullable(),
  termsHash: hash32.nullable(),
  lifecycle: z.enum(["DRAFT", "REGISTERED"]),
  status: z.enum([
    "DRAFT",
    "ACTIVATING",
    "OPEN",
    "SETTLING",
    "PAID",
    "EXPIRED",
    "CANCELLED",
    "UNKNOWN",
  ]),
  /** True only when the chain shows every selected escrow open and the deadline has not passed. */
  payable: z.boolean(),
  reference: z.string(),
  title: z.string(),
  merchant: addressSchema,
  merchantDisplayName: z.string().nullable(),
  amountRaw: rawAmount,
  amountFormatted: z.string(),
  expiresAt: isoDate,
  chainMask: z.number(),
  acceptedChains: z.array(z.number()),
  note: z.string().nullable(),
  tags: z.array(z.string()),
  registrationTx: hash32.nullable(),
  phase: z.number(),
  phaseName: z.string(),
  winnerDepositId: hash32.nullable(),
  acceptedChainId: z.number().nullable(),
  chains: z.array(chainStateSchema),
  items: z.array(
    z.object({
      ordinal: z.number(),
      label: z.string(),
      quantity: z.string(),
      unitAmountRaw: rawAmount,
      lineAmountRaw: rawAmount,
    }),
  ),
  totals: z.object({
    confirmedPrincipalRaw: rawAmount,
    refundedRaw: rawAmount,
    pendingEscrowRaw: rawAmount,
    depositCount: z.number(),
  }),
  createdAt: isoDate,
  projectionAsOf: isoDate.nullable(),
});

export type InvoiceView = z.infer<typeof invoiceViewSchema>;

type InvoiceRow = typeof invoices.$inferSelect;

export function statusOf(
  row: InvoiceRow,
  releaseApplied: boolean,
  now: Date,
): { status: InvoiceView["status"]; payable: boolean } {
  if (row.lifecycle === "DRAFT") return { status: "DRAFT", payable: false };
  const facts = {
    phase: row.phase,
    chainMask: row.chainMask,
    openAckMask: row.openAckMask,
    expiresAt: BigInt(Math.floor(row.expiresAt.getTime() / 1000)),
    nowSeconds: BigInt(Math.floor(now.getTime() / 1000)),
    releaseApplied,
    releasePending: false,
    refundsPending: 0,
  };
  const s: InvoiceDisplayStatus = invoiceDisplayStatus(facts);
  return { status: s, payable: isPayable(facts) };
}

export async function buildInvoiceViews(
  db: Db,
  env: ApiEnv,
  rows: InvoiceRow[],
  now: Date,
): Promise<InvoiceView[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const onchainIds = rows.map((r) => r.onchainId).filter((x): x is string => !!x);
  const [chains, items, deps] = await Promise.all([
    db.select().from(invoiceChains).where(inArray(invoiceChains.invoiceId, ids)),
    db
      .select()
      .from(invoiceItems)
      .where(inArray(invoiceItems.invoiceId, ids))
      .orderBy(asc(invoiceItems.ordinal)),
    onchainIds.length
      ? db.select().from(deposits).where(inArray(deposits.invoiceOnchainId, onchainIds))
      : Promise.resolve([]),
  ]);
  return rows.map((r) => {
    const myDeps = deps.filter((d) => d.invoiceOnchainId === r.onchainId);
    let confirmed = 0n;
    let refunded = 0n;
    let pending = 0n;
    for (const d of myDeps) {
      const rel = BigInt(d.releasedConfirmedRaw);
      const ref = BigInt(d.refundedConfirmedRaw);
      confirmed += rel;
      refunded += ref;
      pending += BigInt(d.receivedRaw) - rel - ref;
    }
    const releaseApplied = myDeps.some(
      (d) => d.decision === 1 && BigInt(d.releasedConfirmedRaw) > 0n,
    );
    const { status, payable } = statusOf(r, releaseApplied, now);
    const accepted = [0, 1]
      .filter((i) => r.chainMask & (1 << i))
      .map((i) => (i === 0 ? 84532 : 1301));
    return {
      id: r.id,
      publicId: r.publicId,
      publicUrlPath: `/pay/${r.publicId}`,
      invoiceId: r.onchainId as `0x${string}` | null,
      termsHash: r.termsHash as `0x${string}` | null,
      lifecycle: r.lifecycle as "DRAFT" | "REGISTERED",
      status,
      payable,
      reference: r.reference,
      title: r.title,
      merchant: r.merchant,
      merchantDisplayName: r.merchantDisplayName,
      amountRaw: r.amountRaw,
      amountFormatted: `${formatUsdc(BigInt(r.amountRaw))} USDC`,
      expiresAt: r.expiresAt.toISOString(),
      chainMask: r.chainMask,
      acceptedChains: accepted,
      note: r.note,
      tags: r.tags,
      registrationTx: r.registrationTx as `0x${string}` | null,
      phase: r.phase,
      phaseName: INVOICE_PHASE_NAMES[r.phase] ?? "Unknown",
      winnerDepositId: r.winnerDepositId as `0x${string}` | null,
      acceptedChainId: r.acceptedChainId === null ? null : Number(r.acceptedChainId),
      chains: chains
        .filter((c) => c.invoiceId === r.id)
        .map((c) => ({
          chainId: Number(c.chainId),
          escrow: c.escrow,
          token: c.token,
          recipient: c.recipient,
          prepareState: c.prepareState,
          openState: c.openState,
          closeState: c.closeState,
        })),
      items: items
        .filter((i) => i.invoiceId === r.id)
        .map((i) => ({
          ordinal: i.ordinal,
          label: i.label,
          quantity: i.quantity,
          unitAmountRaw: i.unitAmountRaw,
          lineAmountRaw: i.lineAmountRaw,
        })),
      totals: {
        confirmedPrincipalRaw: confirmed.toString(),
        refundedRaw: refunded.toString(),
        pendingEscrowRaw: pending.toString(),
        depositCount: myDeps.length,
      },
      createdAt: r.createdAt.toISOString(),
      projectionAsOf: r.projectionAsOf?.toISOString() ?? null,
    };
  });
}

export async function getInvoiceRow(
  db: Db,
  workspaceId: string,
  idOrOnchain: string,
): Promise<InvoiceRow | null> {
  const isUuid = /^[0-9a-f-]{36}$/i.test(idOrOnchain);
  const rows = await db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.workspaceId, workspaceId),
        isUuid ? eq(invoices.id, idOrOnchain) : eq(invoices.onchainId, idOrOnchain.toLowerCase()),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export function explorerRef(chainId: number, hash: string): string {
  const c = paymentChainById(chainId);
  const base = chainId === 5318007 ? "https://lasna.reactscan.net" : c?.explorer;
  return `${base}/tx/${hash}`;
}

export { operations };
