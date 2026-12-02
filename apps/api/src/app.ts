import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { checkpoints, createDb, type DbHandle } from "@tallyback/database";
import { assertManifestAllowed, type DeploymentManifest } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { AuthService } from "./auth/auth";
import { type ApiEnv } from "./config";
import type { AppContext } from "./context";
import { makeClients } from "./lib/chain";
import { createRateLimiter, type RateLimiter } from "./lib/rate-limit";
import { sendError } from "./lib/route";
import { ApiError } from "./lib/errors";
import { buildOpenApi } from "./openapi";
import { registerAuthRoutes } from "./routes/auth";
import { registerIntegrationRoutes } from "./routes/integrations";
import { registerInvoiceRoutes } from "./routes/invoices";
import { registerPublicRoutes } from "./routes/public";
import { registerRecordRoutes } from "./routes/records";
import { importEvidence } from "./lib/evidence";

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
  close(): Promise<void>;
}

export interface BuildOptions {
  env: ApiEnv;
  manifest?: DeploymentManifest;
  db?: DbHandle;
  limiter?: RateLimiter;
  now?: () => Date;
}

export async function buildApp(opts: BuildOptions): Promise<BuiltApp> {
  const { env } = opts;
  const manifest = opts.manifest ?? loadManifest(env.DEPLOYMENT_MANIFEST);
  assertManifestAllowed(env.NODE_ENV, manifest);
  const ownedDb = !opts.db;
  const db = opts.db ?? createDb(env.DATABASE_URL, { max: 10 });
  const limiter = opts.limiter ?? createRateLimiter(env.REDIS_URL);
  const now = opts.now ?? (() => new Date());

  const app = Fastify({
    logger:
      env.LOG_LEVEL === "silent"
        ? false
        : { level: env.LOG_LEVEL, redact: ["req.headers.authorization", "req.headers.cookie"] },
    trustProxy: (env.TRUST_PROXY > 0 ? env.TRUST_PROXY : false) as never,
    genReqId: () => randomUUID(),
    bodyLimit: 1_048_576,
    // Webhook event ids (deterministic, include two 32-byte hashes) are carried in a path parameter.
    routerOptions: { maxParamLength: 400 },
    requestTimeout: 30_000,
  }) as unknown as FastifyInstance;

  const auth = new AuthService(db.db, env, limiter, now);
  const ctx: AppContext = { env, db, manifest, limiter, auth, clients: makeClients(env), now };

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"] },
    },
    hsts: env.NODE_ENV === "production" ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    crossOriginResourcePolicy: { policy: "same-site" },
  });
  await app.register(cors, {
    origin: [new URL(env.WEB_ORIGIN).origin],
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["content-type", "authorization", "x-csrf-token", "idempotency-key"],
    exposedHeaders: ["retry-after", "idempotent-replayed", "content-disposition"],
    maxAge: 600,
  });
  await app.register(cookie);

  app.setNotFoundHandler((req, reply) =>
    sendError(reply, req.id as string, new ApiError(404, "not_found", "Not found")),
  );
  app.setErrorHandler((err, req, reply) => {
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return sendError(
        reply,
        req.id as string,
        new ApiError(
          e.statusCode,
          e.code === "FST_ERR_CTP_INVALID_MEDIA_TYPE"
            ? "unsupported_media_type"
            : "invalid_request",
          e.statusCode === 413 ? "Request body is too large" : "The request could not be processed",
        ),
      );
    }
    req.log.error({ err: e.message }, "unhandled error");
    return sendError(
      reply,
      req.id as string,
      new ApiError(
        500,
        "internal_error",
        "Something went wrong. Try again or use the request ID when reporting the issue.",
      ),
    );
  });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id as string);
    if (req.url.startsWith("/api/") && !reply.hasHeader("cache-control"))
      reply.header("cache-control", "no-store");
  });

  registerAuthRoutes(app, ctx);
  registerInvoiceRoutes(app, ctx);
  registerRecordRoutes(app, ctx);
  registerIntegrationRoutes(app, ctx);
  registerPublicRoutes(app, ctx);

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await db.db.execute(sql`select 1`);
    } catch {
      return reply.status(503).send({ status: "unavailable", reason: "database" });
    }
    const cps = await db.db.select({ at: checkpoints.updatedAt }).from(checkpoints);
    const age = cps.length
      ? (now().getTime() - Math.min(...cps.map((c) => c.at.getTime()))) / 1000
      : null;
    if (age === null || age > 300)
      return reply.status(503).send({ status: "unavailable", reason: "indexer", ageSeconds: age });
    return { status: "ready", indexerAgeSeconds: Math.round(age) };
  });
  let spec: unknown;
  app.get(
    "/openapi.json",
    async () =>
      (spec ??= buildOpenApi({
        title: "Tallyback API",
        version: "1.0.0",
        serverUrl: env.API_ORIGIN,
      })),
  );

  await app.ready();
  const imported = await importEvidence(db.db, env.EVIDENCE_DIR);
  if (imported.rejected.length > 0)
    app.log.warn({ rejected: imported.rejected }, "some evidence files were rejected");

  return {
    app,
    ctx,
    async close() {
      await app.close();
      await limiter.close();
      if (ownedDb) await db.close();
    },
  };
}
