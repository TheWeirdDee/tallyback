import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiKeys, outbox, webhookDeliveries, webhookTargets, webhooks } from "@tallyback/database";
import {
  encryptSecret,
  randomToken,
  resolveSafeTarget,
  sha256Hex,
  UnsafeUrlError,
} from "@tallyback/shared/node";
import { API_KEY_SCOPES } from "../auth/auth";
import type { AppContext } from "../context";
import { badRequest, notFound, unprocessable } from "../lib/errors";
import { LIMITS } from "../lib/rate-limit";
import { defineRoute } from "../lib/route";
import { isoDate, uuid, wid } from "../lib/schemas";

const EVENT_TYPES = [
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

const keyView = z.object({
  id: uuid,
  name: z.string(),
  keyPrefix: z.string(),
  scopes: z.array(z.string()),
  expiresAt: isoDate.nullable(),
  lastUsedAt: isoDate.nullable(),
  revokedAt: isoDate.nullable(),
  createdAt: isoDate,
});

const hookView = z.object({
  id: uuid,
  url: z.string(),
  events: z.array(z.string()),
  active: z.boolean(),
  createdAt: isoDate,
  lastVerifiedAt: isoDate.nullable(),
  /** After a rotation, the previous secret still verifies until this time. */
  previousSecretValidUntil: isoDate.nullable(),
});

type KeyRow = typeof apiKeys.$inferSelect;
type HookRow = typeof webhooks.$inferSelect;
const toKey = (k: KeyRow) => ({
  id: k.id,
  name: k.name,
  keyPrefix: k.keyPrefix,
  scopes: k.scopes,
  expiresAt: k.expiresAt?.toISOString() ?? null,
  lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
  revokedAt: k.revokedAt?.toISOString() ?? null,
  createdAt: k.createdAt.toISOString(),
});
const toHook = (h: HookRow) => ({
  id: h.id,
  url: h.url,
  events: h.events,
  active: h.active,
  createdAt: h.createdAt.toISOString(),
  lastVerifiedAt: h.lastVerifiedAt?.toISOString() ?? null,
  previousSecretValidUntil:
    h.previousSecretUntil && h.previousSecretUntil > new Date()
      ? h.previousSecretUntil.toISOString()
      : null,
});

export function registerIntegrationRoutes(app: FastifyInstance, ctx: AppContext): void {
  const urlPolicy = {
    allowPrivateNetworks: ctx.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
    allowInsecure: ctx.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
  };

  async function validateUrl(url: string): Promise<void> {
    try {
      await resolveSafeTarget(url, urlPolicy);
    } catch (e) {
      const msg = e instanceof UnsafeUrlError ? e.message : "The host could not be resolved";
      throw unprocessable("unsafe_webhook_url", "This endpoint is not allowed.", {
        url: `Use a public https endpoint on port 443 (${msg}).`,
      });
    }
  }

  /* ----------------------------------------------------------------------------- API keys */

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/keys",
    summary: "List API keys (secrets are never shown again)",
    tags: ["API keys"],
    auth: "owner",
    params: wid,
    response: z.array(keyView),
    handler: async ({ app: c, workspaceId }) => {
      const rows = await c.db.db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.workspaceId, workspaceId!))
        .orderBy(desc(apiKeys.createdAt));
      return { data: rows.map(toKey) };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/keys",
    summary: "Create an API key; the secret is returned once",
    tags: ["API keys"],
    auth: "owner",
    params: wid,
    body: z.object({
      name: z.string().trim().min(1).max(60),
      scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).max(API_KEY_SCOPES.length),
      expiresInDays: z.number().int().min(1).max(365).optional(),
    }),
    response: z.object({ key: keyView, secret: z.string() }),
    handler: async ({ app: c, workspaceId, body }) => {
      const prefix = `tbk_${randomBytes(4).toString("hex")}`;
      const secret = randomToken(256);
      const [row] = await c.db.db
        .insert(apiKeys)
        .values({
          workspaceId: workspaceId!,
          name: body.name,
          keyPrefix: prefix,
          secretHash: sha256Hex(secret),
          scopes: [...new Set(body.scopes)],
          expiresAt: body.expiresInDays
            ? new Date(c.now().getTime() + body.expiresInDays * 86_400_000)
            : null,
        })
        .returning();
      return { status: 201, data: { key: toKey(row!), secret: `${prefix}_${secret}` } };
    },
  });

  defineRoute(app, ctx, {
    method: "DELETE",
    path: "/workspaces/{wid}/keys/{id}",
    summary: "Revoke an API key immediately",
    tags: ["API keys"],
    auth: "owner",
    params: wid.extend({ id: uuid }),
    status: 204,
    response: z.null(),
    handler: async ({ app: c, workspaceId, params }) => {
      const r = await c.db.db
        .update(apiKeys)
        .set({ revokedAt: c.now() })
        .where(and(eq(apiKeys.id, params.id), eq(apiKeys.workspaceId, workspaceId!)))
        .returning({ id: apiKeys.id });
      if (r.length === 0) throw notFound();
      return { status: 204, data: null };
    },
  });

  /* ------------------------------------------------------------------------------ Webhooks */

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/webhooks",
    summary: "List webhook endpoints",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid,
    response: z.array(hookView),
    handler: async ({ app: c, workspaceId }) => {
      const rows = await c.db.db
        .select()
        .from(webhooks)
        .where(eq(webhooks.workspaceId, workspaceId!))
        .orderBy(desc(webhooks.createdAt));
      return { data: rows.map(toHook) };
    },
  });

  const eventsSchema = z
    .array(z.enum([...EVENT_TYPES, "*"]))
    .min(1)
    .max(EVENT_TYPES.length + 1);

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/webhooks",
    summary: "Create a webhook endpoint; the signing secret is returned once",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid,
    body: z.object({ url: z.string().url().max(2048), events: eventsSchema }),
    response: z.object({ webhook: hookView, secret: z.string() }),
    handler: async ({ app: c, workspaceId, body }) => {
      await validateUrl(body.url);
      const count = (
        await c.db.db
          .select({ id: webhooks.id })
          .from(webhooks)
          .where(eq(webhooks.workspaceId, workspaceId!))
      ).length;
      if (count >= 10) throw badRequest("A workspace can have at most 10 webhook endpoints.");
      const secret = `whsec_${randomToken(256)}`;
      const [row] = await c.db.db
        .insert(webhooks)
        .values({
          workspaceId: workspaceId!,
          url: body.url,
          events: [...new Set(body.events)],
          secretEnc: encryptSecret(secret, c.env.DATA_ENCRYPTION_KEY),
        })
        .returning();
      return { status: 201, data: { webhook: toHook(row!), secret } };
    },
  });

  defineRoute(app, ctx, {
    method: "PATCH",
    path: "/workspaces/{wid}/webhooks/{id}",
    summary: "Update the URL, events or active flag",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid.extend({ id: uuid }),
    body: z.object({
      url: z.string().url().max(2048).optional(),
      events: eventsSchema.optional(),
      active: z.boolean().optional(),
    }),
    response: hookView,
    handler: async ({ app: c, workspaceId, params, body }) => {
      if (body.url) await validateUrl(body.url);
      const patch: Partial<typeof webhooks.$inferInsert> = {};
      if (body.url) patch.url = body.url;
      if (body.events) patch.events = [...new Set(body.events)];
      if (body.active !== undefined) patch.active = body.active;
      const rows = Object.keys(patch).length
        ? await c.db.db
            .update(webhooks)
            .set(patch)
            .where(and(eq(webhooks.id, params.id), eq(webhooks.workspaceId, workspaceId!)))
            .returning()
        : await c.db.db
            .select()
            .from(webhooks)
            .where(and(eq(webhooks.id, params.id), eq(webhooks.workspaceId, workspaceId!)));
      if (!rows[0]) throw notFound();
      return { status: 200, data: toHook(rows[0]) };
    },
  });

  defineRoute(app, ctx, {
    method: "DELETE",
    path: "/workspaces/{wid}/webhooks/{id}",
    summary: "Delete a webhook endpoint",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid.extend({ id: uuid }),
    status: 204,
    response: z.null(),
    handler: async ({ app: c, workspaceId, params }) => {
      const r = await c.db.db
        .delete(webhooks)
        .where(and(eq(webhooks.id, params.id), eq(webhooks.workspaceId, workspaceId!)))
        .returning({ id: webhooks.id });
      if (r.length === 0) throw notFound();
      return { status: 204, data: null };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/webhooks/{id}/rotate-secret",
    summary: "Rotate the signing secret; the old one stays valid for one hour for receivers",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid.extend({ id: uuid }),
    status: 200,
    response: z.object({ webhook: hookView, secret: z.string() }),
    handler: async ({ app: c, workspaceId, params }) => {
      const cur = (
        await c.db.db
          .select()
          .from(webhooks)
          .where(and(eq(webhooks.id, params.id), eq(webhooks.workspaceId, workspaceId!)))
          .limit(1)
      )[0];
      if (!cur) throw notFound();
      const secret = `whsec_${randomToken(256)}`;
      const [row] = await c.db.db
        .update(webhooks)
        .set({
          secretEnc: encryptSecret(secret, c.env.DATA_ENCRYPTION_KEY),
          previousSecretEnc: cur.secretEnc,
          previousSecretUntil: new Date(c.now().getTime() + 3_600_000),
        })
        .where(eq(webhooks.id, cur.id))
        .returning();
      return { status: 200, data: { webhook: toHook(row!), secret } };
    },
  });

  const deliveryView = z.object({
    eventId: z.string(),
    eventType: z.string().nullable(),
    attempt: z.number(),
    statusCode: z.number().nullable(),
    errorCategory: z.string().nullable(),
    attemptedAt: isoDate,
    nextAttemptAt: isoDate.nullable(),
    state: z.string().nullable(),
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}/webhooks/{id}/deliveries",
    summary: "Delivery attempts, newest first",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid.extend({ id: uuid }),
    query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }),
    response: z.array(deliveryView),
    handler: async ({ app: c, workspaceId, params, query }) => {
      const hook = (
        await c.db.db
          .select({ id: webhooks.id })
          .from(webhooks)
          .where(and(eq(webhooks.id, params.id), eq(webhooks.workspaceId, workspaceId!)))
          .limit(1)
      )[0];
      if (!hook) throw notFound();
      const rows = await c.db.db
        .select({ d: webhookDeliveries, type: outbox.type, state: webhookTargets.status })
        .from(webhookDeliveries)
        .leftJoin(outbox, eq(outbox.eventId, webhookDeliveries.eventId))
        .leftJoin(
          webhookTargets,
          and(
            eq(webhookTargets.webhookId, webhookDeliveries.webhookId),
            eq(webhookTargets.eventId, webhookDeliveries.eventId),
          ),
        )
        .where(eq(webhookDeliveries.webhookId, hook.id))
        .orderBy(desc(webhookDeliveries.attemptedAt))
        .limit(query.limit);
      return {
        data: rows.map((r) => ({
          eventId: r.d.eventId,
          eventType: r.type,
          attempt: r.d.attempt,
          statusCode: r.d.statusCode,
          errorCategory: r.d.errorCategory,
          attemptedAt: r.d.attemptedAt.toISOString(),
          nextAttemptAt: r.d.nextAttemptAt?.toISOString() ?? null,
          state: r.state,
        })),
      };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces/{wid}/webhooks/{id}/redeliver/{eventId}",
    summary: "Queue the same event again (same event id)",
    tags: ["Webhooks"],
    auth: "owner",
    params: wid.extend({ id: uuid, eventId: z.string().min(1).max(200) }),
    status: 202,
    response: z.object({ queued: z.literal(true), eventId: z.string() }),
    handler: async ({ app: c, workspaceId, params }) => {
      await c.limiter.hit(
        `redeliver:${workspaceId}`,
        LIMITS.redeliver.limit,
        LIMITS.redeliver.window,
      );
      const hook = (
        await c.db.db
          .select()
          .from(webhooks)
          .where(and(eq(webhooks.id, params.id), eq(webhooks.workspaceId, workspaceId!)))
          .limit(1)
      )[0];
      if (!hook) throw notFound();
      const ev = (
        await c.db.db
          .select({ id: outbox.eventId })
          .from(outbox)
          .where(and(eq(outbox.eventId, params.eventId), eq(outbox.workspaceId, workspaceId!)))
          .limit(1)
      )[0];
      if (!ev) throw notFound();
      await c.db.db
        .insert(webhookTargets)
        .values({
          webhookId: hook.id,
          eventId: ev.id,
          status: "PENDING",
          attempts: 0,
          nextAttemptAt: c.now(),
        })
        .onConflictDoUpdate({
          target: [webhookTargets.webhookId, webhookTargets.eventId],
          set: {
            status: "PENDING",
            attempts: 0,
            nextAttemptAt: c.now(),
            lockedUntil: null,
            deliveredAt: null,
          },
        });
      return { status: 202, data: { queued: true as const, eventId: ev.id } };
    },
  });
}
