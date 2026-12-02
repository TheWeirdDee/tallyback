import "@fastify/cookie";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { users, workspaces } from "@tallyback/database";
import { randomToken } from "@tallyback/shared/node";
import { SESSION_COOKIE } from "../auth/auth";
import type { AppContext } from "../context";
import { LIMITS } from "../lib/rate-limit";
import { defineRoute } from "../lib/route";
import { addressSchema, uuid, wid } from "../lib/schemas";
import { notFound } from "../lib/errors";

const workspaceView = z.object({
  id: uuid,
  name: z.string(),
  slug: z.string(),
  defaults: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});

export const workspaceDefaults = z.object({
  merchantDisplayName: z.string().max(80).optional(),
  publicNote: z.string().max(500).optional(),
  defaultExpiryHours: z.number().int().min(1).max(720).optional(),
  recipients: z
    .object({ base: addressSchema.optional(), unichain: addressSchema.optional() })
    .optional(),
});

export function toWorkspaceView(w: typeof workspaces.$inferSelect) {
  return {
    id: w.id,
    name: w.name,
    slug: w.slug,
    defaults: w.defaults as Record<string, unknown>,
    createdAt: w.createdAt.toISOString(),
  };
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const secure = ctx.env.NODE_ENV === "production";
  const cookieBase = { path: "/", sameSite: "lax" as const, secure };

  defineRoute(app, ctx, {
    method: "POST",
    path: "/auth/nonce",
    summary: "Issue a one-time, domain-bound sign-in nonce",
    tags: ["Auth"],
    auth: "public",
    status: 200,
    response: z.object({ nonce: z.string(), domain: z.string(), expiresAt: z.string() }),
    handler: async ({ app: c, req }) => {
      await c.limiter.hit(`nonce:${req.ip}`, LIMITS.authNonce.limit, LIMITS.authNonce.window);
      const n = await c.auth.issueNonce();
      return { data: { nonce: n.nonce, domain: n.domain, expiresAt: n.expiresAt.toISOString() } };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/auth/verify",
    summary: "Verify an EIP-4361 message and start a session",
    tags: ["Auth"],
    auth: "public",
    status: 200,
    body: z.object({
      message: z.string().min(1).max(4000),
      signature: z
        .string()
        .regex(/^0x[0-9a-fA-F]+$/)
        .max(400),
    }),
    response: z.object({
      user: z.object({ id: uuid, wallet: z.string() }),
      workspaces: z.array(workspaceView),
      csrfToken: z.string(),
      expiresAt: z.string(),
    }),
    handler: async ({ app: c, req, reply, body }) => {
      await c.limiter.hit(`verify:${req.ip}`, LIMITS.authNonce.limit, LIMITS.authNonce.window);
      const prev = (req as unknown as { cookies?: Record<string, string | undefined> }).cookies?.[
        SESSION_COOKIE
      ];
      const s = await c.auth.verifyAndCreateSession(
        body.message,
        body.signature as `0x${string}`,
        prev,
      );
      let ws = await c.db.db.select().from(workspaces).where(eq(workspaces.ownerId, s.userId));
      if (ws.length === 0) {
        const [w] = await c.db.db
          .insert(workspaces)
          .values({
            ownerId: s.userId,
            name: "My workspace",
            slug: `ws-${randomToken(48)
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "x")
              .slice(0, 10)}`,
          })
          .returning();
        ws = [w!];
      }
      reply.setCookie(SESSION_COOKIE, s.token, {
        ...cookieBase,
        httpOnly: true,
        expires: s.expiresAt,
      });
      // Readable by the web app for the double-submit CSRF header; carries no authority by itself.
      reply.setCookie("tb_csrf", s.csrfToken, {
        ...cookieBase,
        httpOnly: false,
        expires: s.expiresAt,
      });
      return {
        status: 200,
        data: {
          user: { id: s.userId, wallet: s.wallet },
          workspaces: ws.map(toWorkspaceView),
          csrfToken: s.csrfToken,
          expiresAt: s.expiresAt.toISOString(),
        },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/auth/logout",
    summary: "End the current session",
    tags: ["Auth"],
    auth: "session",
    status: 204,
    response: z.null(),
    handler: async ({ app: c, req, reply }) => {
      await c.auth.revoke(
        (req as unknown as { cookies?: Record<string, string | undefined> }).cookies?.[
          SESSION_COOKIE
        ],
      );
      reply.clearCookie(SESSION_COOKIE, cookieBase);
      reply.clearCookie("tb_csrf", cookieBase);
      return { status: 204, data: null };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/me",
    summary: "Current user, owned workspaces and session expiry",
    tags: ["Auth"],
    auth: "session",
    response: z.object({
      user: z.object({ id: uuid, wallet: z.string() }),
      workspaces: z.array(workspaceView),
    }),
    handler: async ({ app: c, auth }) => {
      if (auth?.kind !== "session") throw notFound();
      const ws = await c.db.db.select().from(workspaces).where(eq(workspaces.ownerId, auth.userId));
      return {
        data: {
          user: { id: auth.userId, wallet: auth.wallet },
          workspaces: ws.map(toWorkspaceView),
        },
      };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces",
    summary: "List workspaces owned by the signed-in wallet",
    tags: ["Workspaces"],
    auth: "session",
    response: z.array(workspaceView),
    handler: async ({ app: c, auth }) => {
      if (auth?.kind !== "session") throw notFound();
      const ws = await c.db.db.select().from(workspaces).where(eq(workspaces.ownerId, auth.userId));
      return { data: ws.map(toWorkspaceView) };
    },
  });

  defineRoute(app, ctx, {
    method: "POST",
    path: "/workspaces",
    summary: "Create a workspace",
    tags: ["Workspaces"],
    auth: "session",
    body: z.object({ name: z.string().trim().min(1).max(80) }),
    response: workspaceView,
    handler: async ({ app: c, auth, body }) => {
      if (auth?.kind !== "session") throw notFound();
      await c.limiter.hit(`mkws:${auth.userId}`, 10, 3600);
      const [w] = await c.db.db
        .insert(workspaces)
        .values({
          ownerId: auth.userId,
          name: body.name,
          slug: `ws-${randomToken(48)
            .toLowerCase()
            .replace(/[^a-z0-9]/g, "x")
            .slice(0, 10)}`,
        })
        .returning();
      return { status: 201, data: toWorkspaceView(w!) };
    },
  });

  defineRoute(app, ctx, {
    method: "GET",
    path: "/workspaces/{wid}",
    summary: "Get one workspace",
    tags: ["Workspaces"],
    auth: { workspace: "read" },
    params: wid,
    response: workspaceView,
    handler: async ({ app: c, workspaceId }) => {
      const w = (
        await c.db.db.select().from(workspaces).where(eq(workspaces.id, workspaceId!)).limit(1)
      )[0];
      if (!w) throw notFound();
      return { data: toWorkspaceView(w) };
    },
  });

  defineRoute(app, ctx, {
    method: "PATCH",
    path: "/workspaces/{wid}",
    summary: "Update display name and defaults for future drafts",
    tags: ["Workspaces"],
    auth: "owner",
    params: wid,
    body: z.object({
      name: z.string().trim().min(1).max(80).optional(),
      defaults: workspaceDefaults.optional(),
    }),
    response: workspaceView,
    handler: async ({ app: c, workspaceId, body }) => {
      const patch: Partial<typeof workspaces.$inferInsert> = {};
      if (body.name) patch.name = body.name;
      if (body.defaults) patch.defaults = body.defaults;
      if (Object.keys(patch).length > 0) {
        await c.db.db.update(workspaces).set(patch).where(eq(workspaces.id, workspaceId!));
      }
      const w = (
        await c.db.db
          .select()
          .from(workspaces)
          .where(and(eq(workspaces.id, workspaceId!)))
          .limit(1)
      )[0]!;
      return { status: 200, data: toWorkspaceView(w) };
    },
  });
  void users;
}
