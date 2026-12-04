import { and, desc, eq, gte, lte, or, sql, ilike } from "drizzle-orm";
import { decodeFunctionData, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  invoiceChains,
  invoiceItems,
  invoices,
  projectionDirty,
  users,
  workspaces,
} from "@tallyback/database";
import {
  LASNA_ID,
  PAYMENT_CHAINS,
  chainMaskOf,
  computeInvoiceId,
  computeTermsHash,
  formatUsdc,
  isValidInvoiceAmount,
  lineAmountRaw,
  metadataHash,
  parseRaw,
  registryOf,
} from "@tallyback/shared";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";
import { reduceInvoice, type ChainEvent } from "@tallyback/shared";
import { chainEvents } from "@tallyback/database";
import { explorerRef } from "../lib/invoice-view";
import { encryptSecret, randomToken } from "@tallyback/shared/node";
import type { FastifyInstance } from "fastify";
import type { AppContext } from "../context";
import {
  cancelCalldata,
  coordinatorAddress,
  readOnchainInvoice,
  registrationCalldata,
} from "../lib/chain";
import { decodeCursor, encodeCursor } from "../lib/cursor";
import { badRequest, conflict, notFound, unprocessable } from "../lib/errors";
import { parseIdempotencyKey, requestHash, withIdempotency } from "../lib/idempotency";
import {
  buildInvoiceViews,
  getInvoiceRow,
  invoiceViewSchema,
  itemSchema,
} from "../lib/invoice-view";
import { renderDocument, type PdfLine } from "../lib/pdf";
import { defineRoute } from "../lib/route";
import { addressSchema, hash32, isoDate, pagination, rawAmount, uuid, wid } from "../lib/schemas";

const IDEMPOTENCY_HEADER = [
  {
    name: "Idempotency-Key",
    required: true,
    description:
      "8 to 128 printable ASCII characters. Repeating a request with the same key returns the original draft.",
  },
];

const createBody = z.object({
  reference: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(140),
  amountRaw: rawAmount,
  expiresAt: isoDate,
  acceptedChains: z.array(z.number().int()).min(1).max(2),
  recipients: z.record(z.string(), addressSchema),
  items: z.array(itemSchema).max(50).optional(),
  customer: z
    .object({
      name: z.string().trim().max(120).optional(),
      email: z.string().email().max(254).optional(),
    })
    .optional(),
  note: z.string().max(1000).optional(),
  merchantDisplayName: z.string().trim().max(80).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
});

const registrationTx = z.object({
  chainId: z.literal(LASNA_ID),
  to: addressSchema,
  data: z.string(),
  value: z.literal("0"),
});
const draftResponse = z.object({
  id: uuid,
  publicId: z.string(),
  invoiceId: hash32,
  termsHash: hash32,
  status: z.literal("DRAFT"),
  registrationTransaction: registrationTx,
  warnings: z.array(z.string()),
});

interface DraftInput {
  reference: string;
  title: string;
  amountRaw: string;
  expiresAt: string;
  acceptedChains: number[];
  recipients: Record<string, string>;
  items?: { label: string; quantity: string; unitAmountRaw: string }[];
  merchantDisplayName?: string;
}

interface ValidatedTerms {
  amount: bigint;
  expiresAt: Date;
  chainMask: number;
  baseRecipient: Address;
  unichainRecipient: Address;
  items: {
    ordinal: number;
    label: string;
    quantity: string;
    unitAmountRaw: string;
    lineAmountRaw: string;
  }[];
}

const ZERO = "0x0000000000000000000000000000000000000000" as const;

/** Validates draft terms exactly as the contracts will, so a draft that passes can be registered. */
export function validateDraft(app: AppContext, d: DraftInput, now: Date): ValidatedTerms {
  const errors: Record<string, string> = {};
  const amount = parseRaw(d.amountRaw);
  if (amount === null || !isValidInvoiceAmount(amount)) {
    errors.amountRaw =
      "Enter a USDC amount from 1 to 100,000 with no more than six decimal places.";
  }
  const lim = app.manifest.lasna.limits;
  const expiry = new Date(d.expiresAt);
  const minMs = (lim.minDurationSeconds + 300) * 1000;
  if (!(expiry.getTime() >= now.getTime() + minMs)) {
    errors.expiresAt = `Choose an expiry at least ${Math.ceil((lim.minDurationSeconds + 300) / 60)} minutes from now.`;
  } else if (expiry.getTime() > now.getTime() + (lim.maxDurationSeconds - 3600) * 1000) {
    errors.expiresAt = "Choose an expiry within 30 days.";
  }
  const chains = [...new Set(d.acceptedChains)];
  if (
    chains.length !== d.acceptedChains.length ||
    chains.some((c) => !PAYMENT_CHAINS.some((p) => p.id === c))
  ) {
    errors.acceptedChains = "Choose Base Sepolia, Unichain Sepolia or both.";
  }
  const reserved = new Set(
    [
      app.manifest.base.escrow.address,
      app.manifest.unichain.escrow.address,
      app.manifest.base.token.address,
      app.manifest.unichain.token.address,
      app.manifest.lasna.coordinator.address,
      app.manifest.base.callbackProxy,
      app.manifest.unichain.callbackProxy,
      ZERO,
    ].map((a) => a.toLowerCase()),
  );
  let base: Address = ZERO;
  let uni: Address = ZERO;
  for (const c of chains) {
    const r = d.recipients[String(c)];
    if (!r || reserved.has(r.toLowerCase())) {
      errors[`recipients.${c}`] = "Enter a valid receiving wallet for this network.";
    } else if (c === PAYMENT_CHAINS[0].id) base = r as Address;
    else uni = r as Address;
  }
  for (const k of Object.keys(d.recipients)) {
    if (!chains.includes(Number(k)))
      errors[`recipients.${k}`] = "This network is not selected for the invoice.";
  }

  const items: ValidatedTerms["items"] = [];
  if (d.items && d.items.length > 0) {
    let sum = 0n;
    d.items.forEach((it, i) => {
      const unit = parseRaw(it.unitAmountRaw);
      const line = unit === null ? null : lineAmountRaw(it.quantity, unit);
      if (line === null)
        errors[`items.${i}`] = "Each line must be an exact amount in USDC base units.";
      else {
        sum += line;
        items.push({
          ordinal: i,
          label: it.label,
          quantity: it.quantity,
          unitAmountRaw: it.unitAmountRaw,
          lineAmountRaw: line.toString(),
        });
      }
    });
    if (amount !== null && sum !== amount && !errors.items) {
      errors.items = `Line items total ${formatUsdc(sum)} USDC but the invoice amount is ${formatUsdc(amount)} USDC.`;
    }
  }
  if (Object.keys(errors).length > 0)
    throw unprocessable("invalid_terms", "The invoice terms are not valid.", errors);
  return {
    amount: amount!,
    expiresAt: expiry,
    chainMask: chainMaskOf(chains),
    baseRecipient: base,
    unichainRecipient: uni,
    items,
  };
}

function termsJsonOf(args: {
  reference: string;
  title: string;
  merchantDisplayName?: string | null;
  items: ValidatedTerms["items"];
  nonce: string;
}) {
  return {
    reference: args.reference,
    title: args.title,
    merchantDisplayName: args.merchantDisplayName ?? null,
    items: args.items.map((i) => ({
      label: i.label,
      quantity: i.quantity,
      unitAmountRaw: i.unitAmountRaw,
    })),
    nonce: args.nonce,
  };
}

async function ownerWallet(app: AppContext, workspaceId: string): Promise<Address> {
  const r = await app.db.db
    .select({ wallet: users.wallet })
    .from(workspaces)
    .innerJoin(users, eq(users.id, workspaces.ownerId))
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!r[0]) throw notFound();
  return r[0].wallet as Address;
}

function statusCondition(status: string) {
  switch (status) {
    case "DRAFT":
      return sql`${invoices.lifecycle} = 'DRAFT'`;
    case "ACTIVATING":
      return sql`${invoices.lifecycle} = 'REGISTERED' and (${invoices.phase} = 1 or (${invoices.phase} = 2 and (${invoices.openAckMask} & ${invoices.chainMask}) <> ${invoices.chainMask}))`;
    case "OPEN":
      return sql`${invoices.phase} = 2 and (${invoices.openAckMask} & ${invoices.chainMask}) = ${invoices.chainMask}`;
    case "SETTLING":
      return sql`${invoices.phase} = 3 and not exists (select 1 from deposits d where d.invoice_onchain_id = ${invoices.onchainId} and d.decision = 1 and d.released_confirmed_raw > 0)`;
    case "PAID":
      return sql`${invoices.phase} = 3 and exists (select 1 from deposits d where d.invoice_onchain_id = ${invoices.onchainId} and d.decision = 1 and d.released_confirmed_raw > 0)`;
    case "EXPIRED":
      return sql`${invoices.phase} = 4`;
    case "CANCELLED":
      return sql`${invoices.phase} = 5`;
    default:
      return sql`true`;
  }
}

export function registerInvoiceRoutes(app: FastifyInstance, ctx: AppContext): void {
  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/invoices/import",
    summary: "Recover an owned invoice from verified coordinator terms",
    tags: ["Invoices"],
    auth: "owner",
    params: wid,
    body: z.object({
      invoiceId: hash32,
      reference: z.string().trim().min(1).max(64).optional(),
      title: z.string().trim().min(1).max(140).optional(),
    }),
    response: z.object({ id: uuid, publicId: z.string(), imported: z.boolean() }),
    handler: async ({ app: c, workspaceId, body }) => {
      const invoiceId = body.invoiceId.toLowerCase() as Hex;
      const merchant = await ownerWallet(c, workspaceId!);
      const chain = await readOnchainInvoice(c, invoiceId);
      if (chain.phase === 0 || chain.terms.merchant.toLowerCase() !== merchant.toLowerCase())
        throw notFound("No invoice owned by this wallet was found on the coordinator.");
      if (
        computeInvoiceId({
          coordinator: coordinatorAddress(c.manifest),
          merchant: chain.terms.merchant,
          salt: chain.terms.salt,
        }).toLowerCase() !== invoiceId ||
        computeTermsHash(invoiceId, chain.terms, registryOf(c.manifest)).toLowerCase() !==
          chain.termsHash.toLowerCase()
      )
        throw conflict("terms_mismatch", "The coordinator terms do not match this deployment.");
      return c.db.db.transaction(async (tx) => {
        // The unique on-chain id also makes concurrent recovery requests safe.
        const [inserted] = await tx
          .insert(invoices)
          .values({
            workspaceId: workspaceId!,
            publicId: randomToken(192),
            onchainId: invoiceId,
            merchant: merchant.toLowerCase(),
            salt: chain.terms.salt.toLowerCase(),
            termsHash: chain.termsHash.toLowerCase(),
            amountRaw: chain.terms.amount.toString(),
            expiresAt: new Date(Number(chain.terms.expiresAt) * 1000),
            chainMask: chain.terms.chainMask,
            recipientBase:
              chain.terms.chainMask & 1 ? chain.terms.baseRecipient.toLowerCase() : null,
            recipientUnichain:
              chain.terms.chainMask & 2 ? chain.terms.unichainRecipient.toLowerCase() : null,
            metadataHash: chain.terms.metadataHash.toLowerCase(),
            termsJson: { recoveredFromChain: true },
            reference: body.reference ?? `Recovered-${invoiceId.slice(2, 14)}`,
            title: body.title ?? "Recovered invoice",
            lifecycle: "REGISTERED",
            phase: chain.phase,
            version: chain.version,
            prepareAckMask: chain.prepareAckMask,
            openAckMask: chain.openAckMask,
            winnerDepositId: /^0x0+$/.test(chain.winnerDepositId)
              ? null
              : chain.winnerDepositId.toLowerCase(),
          })
          .onConflictDoNothing({ target: invoices.onchainId })
          .returning();
        const row =
          inserted ??
          (await tx.select().from(invoices).where(eq(invoices.onchainId, invoiceId)).limit(1))[0];
        if (!row || row.workspaceId !== workspaceId)
          throw conflict(
            "already_imported",
            "This invoice is already assigned to another workspace.",
          );
        if (inserted) {
          for (const def of PAYMENT_CHAINS) {
            if (!(chain.terms.chainMask & (1 << def.index))) continue;
            const mc = def.index === 0 ? c.manifest.base : c.manifest.unichain;
            await tx.insert(invoiceChains).values({
              invoiceId: row.id,
              chainId: BigInt(def.id),
              escrow: mc.escrow.address.toLowerCase(),
              token: mc.token.address.toLowerCase(),
              recipient: (def.index === 0
                ? chain.terms.baseRecipient
                : chain.terms.unichainRecipient
              ).toLowerCase(),
            });
          }
          await tx
            .insert(projectionDirty)
            .values({ invoiceOnchainId: invoiceId })
            .onConflictDoNothing();
        }
        return {
          status: inserted ? 201 : 200,
          data: { id: row.id, publicId: row.publicId, imported: !!inserted },
        };
      });
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/invoices",
    summary: "Create a draft invoice and return the unsigned registration transaction",
    tags: ["Invoices"],
    auth: { workspace: "write" },
    params: wid,
    body: createBody,
    headers: IDEMPOTENCY_HEADER,
    response: draftResponse,
    handler: async ({ app: c, req, reply, workspaceId, body }) => {
      const key = parseIdempotencyKey(req.headers["idempotency-key"]);
      const path = `/workspaces/${workspaceId}/invoices`;
      const merchant = await ownerWallet(c, workspaceId!);
      const result = await withIdempotency(
        c.db.db,
        {
          workspaceId: workspaceId!,
          key,
          method: "POST",
          path,
          hash: requestHash("POST", path, body),
        },
        async (tx) => {
          const v = validateDraft(c, body, c.now());
          const salt =
            `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}` as Hex;
          const nonce = randomToken(128);
          const termsJson = termsJsonOf({
            reference: body.reference,
            title: body.title,
            merchantDisplayName: body.merchantDisplayName,
            items: v.items,
            nonce,
          });
          const mh = metadataHash(termsJson);
          const invoiceId = computeInvoiceId({
            coordinator: coordinatorAddress(c.manifest),
            merchant,
            salt,
          });
          const terms = {
            merchant,
            salt,
            amount: v.amount,
            expiresAt: BigInt(Math.floor(v.expiresAt.getTime() / 1000)),
            chainMask: v.chainMask,
            baseRecipient: v.baseRecipient,
            unichainRecipient: v.unichainRecipient,
            metadataHash: mh,
          };
          const termsHash = computeTermsHash(invoiceId, terms, registryOf(c.manifest));
          const publicId = randomToken(192);
          const dup = await tx
            .select({ id: invoices.id })
            .from(invoices)
            .where(
              and(eq(invoices.workspaceId, workspaceId!), eq(invoices.reference, body.reference)),
            )
            .limit(1);
          const [row] = await tx
            .insert(invoices)
            .values({
              workspaceId: workspaceId!,
              publicId,
              onchainId: invoiceId,
              merchant: merchant.toLowerCase(),
              salt,
              termsHash,
              amountRaw: v.amount.toString(),
              expiresAt: v.expiresAt,
              chainMask: v.chainMask,
              recipientBase: v.baseRecipient === ZERO ? null : v.baseRecipient.toLowerCase(),
              recipientUnichain:
                v.unichainRecipient === ZERO ? null : v.unichainRecipient.toLowerCase(),
              metadataHash: mh,
              termsJson,
              reference: body.reference,
              title: body.title,
              merchantDisplayName: body.merchantDisplayName ?? null,
              customerEnc: body.customer
                ? encryptSecret(JSON.stringify(body.customer), c.env.DATA_ENCRYPTION_KEY)
                : null,
              note: body.note ?? null,
              tags: body.tags ?? [],
            })
            .returning();
          if (v.items.length > 0) {
            await tx.insert(invoiceItems).values(
              v.items.map((i) => ({
                invoiceId: row!.id,
                ordinal: i.ordinal,
                label: i.label,
                quantity: i.quantity,
                unitAmountRaw: i.unitAmountRaw,
                lineAmountRaw: i.lineAmountRaw,
              })),
            );
          }
          for (const chain of PAYMENT_CHAINS) {
            if (!(v.chainMask & (1 << chain.index))) continue;
            const mc = chain.index === 0 ? c.manifest.base : c.manifest.unichain;
            await tx.insert(invoiceChains).values({
              invoiceId: row!.id,
              chainId: BigInt(chain.id),
              escrow: mc.escrow.address.toLowerCase(),
              token: mc.token.address.toLowerCase(),
              recipient: (chain.index === 0 ? v.baseRecipient : v.unichainRecipient).toLowerCase(),
            });
          }
          const warnings = dup.length > 0 ? ["DUPLICATE_REFERENCE"] : [];
          const body2 = {
            id: row!.id,
            publicId,
            invoiceId,
            termsHash,
            status: "DRAFT" as const,
            registrationTransaction: {
              chainId: LASNA_ID,
              to: coordinatorAddress(c.manifest),
              data: registrationCalldata(terms),
              value: "0" as const,
            },
            warnings,
          };
          return { status: 201, body: body2, resourceId: row!.id };
        },
      );
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return { status: result.status, data: result.body as z.infer<typeof draftResponse> };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/invoices",
    summary: "List invoices with filters and stable cursor pagination",
    tags: ["Invoices"],
    auth: { workspace: "read" },
    params: wid,
    query: pagination.extend({
      status: z
        .enum(["DRAFT", "ACTIVATING", "OPEN", "SETTLING", "PAID", "EXPIRED", "CANCELLED"])
        .optional(),
      chain: z.coerce.number().int().optional(),
      search: z.string().trim().max(100).optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
    }),
    response: z.array(invoiceViewSchema),
    handler: async ({ app: c, workspaceId, query }) => {
      const cur = decodeCursor(c.env.SESSION_SECRET, query.cursor);
      const conds = [eq(invoices.workspaceId, workspaceId!)];
      if (query.status) conds.push(statusCondition(query.status));
      if (query.chain) {
        const idx = PAYMENT_CHAINS.find((p) => p.id === query.chain)?.index;
        if (idx === undefined) throw badRequest("Unsupported chain filter");
        conds.push(sql`(${invoices.chainMask} & ${1 << idx}) <> 0`);
      }
      if (query.search) {
        const s = query.search.replace(/[%_\\]/g, (m) => `\\${m}`);
        conds.push(
          or(
            ilike(invoices.reference, `%${s}%`),
            ilike(invoices.title, `%${s}%`),
            ilike(invoices.onchainId, `${s.toLowerCase()}%`),
          )!,
        );
      }
      if (query.from) conds.push(gte(invoices.createdAt, new Date(query.from)));
      if (query.to) conds.push(lte(invoices.createdAt, new Date(query.to)));
      if (cur)
        conds.push(sql`(${invoices.createdAt}, ${invoices.id}) < (${new Date(cur.t)}, ${cur.id})`);
      const rows = await c.db.db
        .select()
        .from(invoices)
        .where(and(...conds))
        .orderBy(desc(invoices.createdAt), desc(invoices.id))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const next =
        rows.length > query.limit && last
          ? encodeCursor(c.env.SESSION_SECRET, { t: last.createdAt.toISOString(), id: last.id })
          : undefined;
      const views = await buildInvoiceViews(c.db.db, c.env, page, c.now());
      return { data: views, meta: { nextCursor: next, asOf: c.now().toISOString() } };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/invoices/{id}",
    summary: "Get one invoice, including per-chain preparation state",
    tags: ["Invoices"],
    auth: { workspace: "read" },
    params: wid.extend({ id: z.string().min(1).max(80) }),
    response: invoiceViewSchema,
    handler: async ({ app: c, workspaceId, params }) => {
      const row = await getInvoiceRow(c.db.db, workspaceId!, params.id);
      if (!row) throw notFound();
      const [view] = await buildInvoiceViews(c.db.db, c.env, [row], c.now());
      return { data: view! };
    },
  });

  defineRoute(app, ctx, {
    method: "PATCH",
    path: "/workspaces/{wid}/invoices/{id}",
    summary: "Edit a draft, or only internal fields after registration",
    tags: ["Invoices"],
    auth: { workspace: "write" },
    params: wid.extend({ id: z.string().min(1).max(80) }),
    body: z.object({
      note: z.string().max(1000).nullable().optional(),
      tags: z.array(z.string().trim().min(1).max(32)).max(10).optional(),
      reference: z.string().trim().min(1).max(64).optional(),
      title: z.string().trim().min(1).max(140).optional(),
      merchantDisplayName: z.string().trim().max(80).nullable().optional(),
      amountRaw: rawAmount.optional(),
      expiresAt: isoDate.optional(),
      acceptedChains: z.array(z.number().int()).min(1).max(2).optional(),
      recipients: z.record(z.string(), addressSchema).optional(),
      items: z.array(itemSchema).max(50).optional(),
    }),
    response: z.object({
      invoice: invoiceViewSchema,
      registrationTransaction: registrationTx.nullable(),
    }),
    handler: async ({ app: c, workspaceId, params, body }) => {
      const row = await getInvoiceRow(c.db.db, workspaceId!, params.id);
      if (!row) throw notFound();
      const financial = [
        "amountRaw",
        "expiresAt",
        "acceptedChains",
        "recipients",
        "items",
        "reference",
        "title",
        "merchantDisplayName",
      ].some((k) => (body as Record<string, unknown>)[k] !== undefined);
      if (row.lifecycle === "REGISTERED") {
        if (financial)
          throw conflict(
            "terms_immutable",
            "Payment terms cannot be edited after registration. Create a replacement invoice instead.",
          );
        await c.db.db
          .update(invoices)
          .set({
            note: body.note === undefined ? row.note : body.note,
            tags: body.tags ?? row.tags,
            updatedAt: c.now(),
          })
          .where(eq(invoices.id, row.id));
        const fresh = (await getInvoiceRow(c.db.db, workspaceId!, row.id))!;
        const [view] = await buildInvoiceViews(c.db.db, c.env, [fresh], c.now());
        return { status: 200, data: { invoice: view!, registrationTransaction: null } };
      }
      // Draft: recompute the commitment from the merged terms.
      const merged: DraftInput = {
        reference: body.reference ?? row.reference,
        title: body.title ?? row.title,
        amountRaw: body.amountRaw ?? row.amountRaw,
        expiresAt: body.expiresAt ?? row.expiresAt.toISOString(),
        acceptedChains:
          body.acceptedChains ??
          PAYMENT_CHAINS.filter((p) => row.chainMask & (1 << p.index)).map((p) => p.id),
        recipients: body.recipients ?? {
          ...(row.recipientBase ? { [PAYMENT_CHAINS[0].id]: row.recipientBase } : {}),
          ...(row.recipientUnichain ? { [PAYMENT_CHAINS[1].id]: row.recipientUnichain } : {}),
        },
        items:
          body.items ??
          (await c.db.db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, row.id))).map(
            (i) => ({ label: i.label, quantity: i.quantity, unitAmountRaw: i.unitAmountRaw }),
          ),
        merchantDisplayName:
          body.merchantDisplayName === undefined
            ? (row.merchantDisplayName ?? undefined)
            : (body.merchantDisplayName ?? undefined),
      };
      const v = validateDraft(c, merged, c.now());
      const prevNonce = (row.termsJson as { nonce?: string }).nonce ?? randomToken(128);
      const termsJson = termsJsonOf({
        reference: merged.reference,
        title: merged.title,
        merchantDisplayName: merged.merchantDisplayName,
        items: v.items,
        nonce: prevNonce,
      });
      const mh = metadataHash(termsJson);
      const merchant = row.merchant as Address;
      const invoiceId = row.onchainId as Hex;
      const terms = {
        merchant,
        salt: row.salt as Hex,
        amount: v.amount,
        expiresAt: BigInt(Math.floor(v.expiresAt.getTime() / 1000)),
        chainMask: v.chainMask,
        baseRecipient: v.baseRecipient,
        unichainRecipient: v.unichainRecipient,
        metadataHash: mh,
      };
      const termsHash = computeTermsHash(invoiceId, terms, registryOf(c.manifest));
      await c.db.db.transaction(async (tx) => {
        await tx
          .update(invoices)
          .set({
            reference: merged.reference,
            title: merged.title,
            merchantDisplayName: merged.merchantDisplayName ?? null,
            amountRaw: v.amount.toString(),
            expiresAt: v.expiresAt,
            chainMask: v.chainMask,
            recipientBase: v.baseRecipient === ZERO ? null : v.baseRecipient.toLowerCase(),
            recipientUnichain:
              v.unichainRecipient === ZERO ? null : v.unichainRecipient.toLowerCase(),
            metadataHash: mh,
            termsJson,
            termsHash,
            note: body.note === undefined ? row.note : body.note,
            tags: body.tags ?? row.tags,
            updatedAt: c.now(),
          })
          .where(eq(invoices.id, row.id));
        await tx.delete(invoiceItems).where(eq(invoiceItems.invoiceId, row.id));
        if (v.items.length > 0)
          await tx.insert(invoiceItems).values(
            v.items.map((i) => ({
              invoiceId: row.id,
              ordinal: i.ordinal,
              label: i.label,
              quantity: i.quantity,
              unitAmountRaw: i.unitAmountRaw,
              lineAmountRaw: i.lineAmountRaw,
            })),
          );
        await tx.delete(invoiceChains).where(eq(invoiceChains.invoiceId, row.id));
        for (const chain of PAYMENT_CHAINS) {
          if (!(v.chainMask & (1 << chain.index))) continue;
          const mc = chain.index === 0 ? c.manifest.base : c.manifest.unichain;
          await tx.insert(invoiceChains).values({
            invoiceId: row.id,
            chainId: BigInt(chain.id),
            escrow: mc.escrow.address.toLowerCase(),
            token: mc.token.address.toLowerCase(),
            recipient: (chain.index === 0 ? v.baseRecipient : v.unichainRecipient).toLowerCase(),
          });
        }
      });
      const fresh = (await getInvoiceRow(c.db.db, workspaceId!, row.id))!;
      const [view] = await buildInvoiceViews(c.db.db, c.env, [fresh], c.now());
      return {
        status: 200,
        data: {
          invoice: view!,
          registrationTransaction: {
            chainId: LASNA_ID,
            to: coordinatorAddress(c.manifest),
            data: registrationCalldata(terms),
            value: "0" as const,
          },
        },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/invoices/{id}/registration",
    summary: "Attach a registration transaction hash (a hint; chain state stays authoritative)",
    tags: ["Invoices"],
    auth: { workspace: "write" },
    params: wid.extend({ id: z.string().min(1).max(80) }),
    body: z.object({ txHash: hash32 }),
    status: 202,
    response: z.object({ verified: z.boolean(), reason: z.string().nullable() }),
    handler: async ({ app: c, workspaceId, params, body }) => {
      const row = await getInvoiceRow(c.db.db, workspaceId!, params.id);
      if (!row) throw notFound();
      const tx = await c.clients.lasna
        .getTransaction({ hash: body.txHash as Hex })
        .catch(() => null);
      let reason: string | null = null;
      if (!tx) reason = "The transaction was not found on Reactive Lasna yet.";
      else if (tx.to?.toLowerCase() !== coordinatorAddress(c.manifest).toLowerCase())
        reason = "The transaction was not sent to the invoice coordinator.";
      else if (tx.from.toLowerCase() !== row.merchant)
        reason = "The transaction was not sent by the merchant wallet.";
      else {
        try {
          const dec = decodeFunctionData({ abi: invoiceCoordinatorAbi, data: tx.input });
          const t = (
            dec.args as unknown as [
              {
                salt: Hex;
                amount: bigint;
                expiresAt: bigint;
                chainMask: number;
                metadataHash: Hex;
              },
            ]
          )[0];
          if (
            dec.functionName !== "registerInvoice" ||
            t.salt.toLowerCase() !== row.salt.toLowerCase() ||
            t.amount.toString() !== row.amountRaw ||
            t.metadataHash.toLowerCase() !== row.metadataHash.toLowerCase() ||
            Number(t.expiresAt) !== Math.floor(row.expiresAt.getTime() / 1000) ||
            Number(t.chainMask) !== row.chainMask
          ) {
            reason = "The transaction terms do not match this draft.";
          }
        } catch {
          reason = "The transaction is not an invoice registration.";
        }
      }
      if (!reason) {
        await c.db.db
          .update(invoices)
          .set({ registrationTx: body.txHash.toLowerCase(), updatedAt: c.now() })
          .where(eq(invoices.id, row.id));
        // Ask the worker to re-project; the projection, not this hint, decides the state.
        if (row.onchainId)
          await c.db.db
            .insert(projectionDirty)
            .values({ invoiceOnchainId: row.onchainId })
            .onConflictDoNothing();
      }
      return { status: 202, data: { verified: reason === null, reason } };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/invoices/{id}/cancel-transaction",
    summary: "Unsigned cancellation transaction for the merchant wallet to sign",
    tags: ["Invoices"],
    auth: "owner",
    params: wid.extend({ id: z.string().min(1).max(80) }),
    status: 200,
    response: z.object({ transaction: registrationTx, warning: z.string() }),
    handler: async ({ app: c, workspaceId, params }) => {
      const row = await getInvoiceRow(c.db.db, workspaceId!, params.id);
      if (!row || !row.onchainId) throw notFound();
      const chain = await readOnchainInvoice(c, row.onchainId as Hex);
      if (chain.phase === 0)
        throw conflict("not_registered", "This invoice has not been registered on chain.");
      if (chain.phase >= 3)
        throw conflict("not_cancellable", "This invoice can no longer be cancelled.");
      return {
        status: 200,
        data: {
          transaction: {
            chainId: LASNA_ID,
            to: coordinatorAddress(c.manifest),
            data: cancelCalldata(row.onchainId as Hex),
            value: "0" as const,
          },
          warning:
            "Cancel this unpaid invoice? A payment already accepted by Reactive will still settle.",
        },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/invoices/{id}/timeline",
    summary: "Chain events for one invoice, with transaction links and finality",
    tags: ["Invoices"],
    auth: { workspace: "read" },
    params: wid.extend({ id: z.string().min(1).max(80) }),
    response: z.array(
      z.object({
        at: isoDate,
        kind: z.string(),
        label: z.string(),
        chainId: z.number(),
        txHash: hash32,
        blockNumber: z.string(),
        logIndex: z.number(),
        finality: z.enum(["included", "safe", "finalized"]),
        explorerUrl: z.string(),
        refId: hash32.optional(),
      }),
    ),
    handler: async ({ app: c, workspaceId, params }) => {
      const row = await getInvoiceRow(c.db.db, workspaceId!, params.id);
      if (!row) throw notFound();
      if (!row.onchainId) return { data: [] };
      const rows = await c.db.db
        .select()
        .from(chainEvents)
        .where(
          and(eq(chainEvents.invoiceOnchainId, row.onchainId), eq(chainEvents.canonical, true)),
        );
      const events: ChainEvent[] = rows.map((r) => ({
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
      }));
      const p = reduceInvoice(row.onchainId as Hex, events);
      return {
        data: p.timeline.map((t) => ({
          at: t.at.toISOString(),
          kind: t.kind,
          label: t.label,
          chainId: t.chainId,
          txHash: t.txHash,
          blockNumber: t.blockNumber.toString(),
          logIndex: t.logIndex,
          finality: t.finality,
          explorerUrl: explorerRef(t.chainId, t.txHash),
          refId: t.refId,
        })),
      };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/invoices/{id}/document",
    summary: "Downloadable invoice document (PDF)",
    tags: ["Invoices"],
    auth: { workspace: "read" },
    params: wid.extend({ id: z.string().min(1).max(80) }),
    response: z.unknown(),
    handler: async ({ app: c, workspaceId, params, reply }) => {
      const row = await getInvoiceRow(c.db.db, workspaceId!, params.id);
      if (!row) throw notFound();
      const [v] = await buildInvoiceViews(c.db.db, c.env, [row], c.now());
      const lines: PdfLine[] = [
        { text: `Invoice ${v!.reference}`, bold: true, size: 20, gap: 6 },
        { text: v!.title, size: 13, gap: 10 },
        { text: `Amount due: ${v!.amountFormatted}`, bold: true, size: 14, gap: 8 },
        { text: `Merchant wallet: ${v!.merchant}` },
        ...(v!.merchantDisplayName ? [{ text: `Merchant: ${v!.merchantDisplayName}` }] : []),
        { text: `Expires: ${v!.expiresAt}`, gap: 8 },
        { text: "Receiving wallets (USDC, testnet)", bold: true, gap: 2 },
        ...v!.chains.map((ch) => ({
          text: `${PAYMENT_CHAINS.find((p) => p.id === ch.chainId)?.name}: ${ch.recipient}`,
        })),
        { text: "", gap: 4 },
        ...(v!.items.length
          ? [
              { text: "Line items", bold: true, gap: 2 },
              ...v!.items.map((i) => ({
                text: `${i.quantity} x ${i.label} @ ${formatUsdc(BigInt(i.unitAmountRaw))} = ${formatUsdc(BigInt(i.lineAmountRaw))} USDC`,
              })),
            ]
          : []),
        { text: "", gap: 6 },
        { text: `Pay at: ${c.env.WEB_ORIGIN}${v!.publicUrlPath}`, gap: 6 },
        { text: `Invoice id: ${v!.invoiceId ?? "not registered yet"}` },
        { text: `Status as of ${c.now().toISOString()}: ${v!.status}`, gap: 10 },
        {
          text: "Testnet only. These tokens have no monetary value. Do not send real funds.",
          bold: true,
        },
        {
          text: "This document is generated from the payment terms and on-chain records; it is not a tax invoice.",
        },
      ];
      const bytes = await renderDocument(
        `Invoice ${v!.reference}`,
        lines,
        "TESTNET - NO MONETARY VALUE",
      );
      reply
        .header("content-type", "application/pdf")
        .header(
          "content-disposition",
          `attachment; filename="invoice-${v!.reference.replace(/[^A-Za-z0-9._-]/g, "_")}.pdf"`,
        )
        .send(Buffer.from(bytes));
      return { data: null, raw: true };
    },
  });
}
