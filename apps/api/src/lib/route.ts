import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z, ZodError, type ZodType } from "zod";
import { ApiError, badRequest } from "./errors";
import type { AuthContext } from "../auth/auth";
import type { AppContext } from "../context";

export type AuthMode =
  | "public"
  /** Any signed-in wallet session. */
  | "session"
  /** Session owner or API key with the given scope, for `/workspaces/{wid}/...` resources. */
  | { workspace: "read" | "write"; scope?: string }
  /** Wallet session of the workspace owner only (keys, webhooks). */
  | "owner";

export interface HandlerCtx<P, Q, B> {
  app: AppContext;
  req: FastifyRequest;
  reply: FastifyReply;
  requestId: string;
  auth: AuthContext | null;
  params: P;
  query: Q;
  body: B;
  /** Resolved workspace id for workspace routes. */
  workspaceId: string | null;
}

export interface HandlerResult<R> {
  status?: number;
  data: R;
  meta?: Record<string, unknown>;
  /** When true the handler already wrote the reply (streams, files). */
  raw?: boolean;
}

export interface RouteDef<
  P extends ZodType,
  Q extends ZodType,
  B extends ZodType,
  R extends ZodType,
> {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  tags: string[];
  auth: AuthMode;
  params?: P;
  query?: Q;
  body?: B;
  response: R;
  status?: number;
  /** Extra documented headers, e.g. Idempotency-Key. */
  headers?: { name: string; required: boolean; description: string }[];
  rateLimit?: { key: "publicRead" | "publicPrepare" | "authNonce" | "none" };
  handler(ctx: HandlerCtx<z.infer<P>, z.infer<Q>, z.infer<B>>): Promise<HandlerResult<z.infer<R>>>;
}

export interface RegisteredRoute {
  method: string;
  path: string;
  summary: string;
  tags: string[];
  auth: AuthMode;
  params?: ZodType;
  query?: ZodType;
  body?: ZodType;
  response: ZodType;
  status: number;
  headers?: { name: string; required: boolean; description: string }[];
}

export const registry: RegisteredRoute[] = [];

function fieldErrorsOf(e: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of e.issues) {
    const key = issue.path.join(".") || "_";
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

/** Default schema for routes that take no params, query or body. */
export const EMPTY = z.object({});

export function defineRoute<
  P extends ZodType = typeof EMPTY,
  Q extends ZodType = typeof EMPTY,
  B extends ZodType = typeof EMPTY,
  R extends ZodType = ZodType,
>(app: FastifyInstance, ctx: AppContext, def: RouteDef<P, Q, B, R>): void {
  const status = def.status ?? (def.method === "POST" ? 201 : 200);
  registry.push({
    method: def.method,
    path: def.path,
    summary: def.summary,
    tags: def.tags,
    auth: def.auth,
    params: def.params,
    query: def.query,
    body: def.body,
    response: def.response,
    status,
    headers: def.headers,
  });

  // Fastify path syntax uses :param; the registry keeps OpenAPI-style {param}.
  const url = `/api/v1${def.path}`.replace(/\{(\w+)\}/g, ":$1");
  app.route({
    method: def.method,
    url,
    handler: async (req, reply) => {
      const requestId = req.id as string;
      try {
        const params = (def.params ? def.params.parse(req.params) : {}) as z.infer<P>;
        const query = (def.query ? def.query.parse(req.query) : {}) as z.infer<Q>;
        let body = {} as z.infer<B>;
        if (def.body) {
          const parsed = def.body.safeParse(req.body ?? {});
          if (!parsed.success)
            throw badRequest("Request body is invalid", fieldErrorsOf(parsed.error));
          body = parsed.data as z.infer<B>;
        }
        const resolved = await ctx.auth.resolve(
          req,
          def.auth,
          params as Record<string, string>,
          def.method,
        );
        const result = await def.handler({
          app: ctx,
          req,
          reply,
          requestId,
          auth: resolved.auth,
          workspaceId: resolved.workspaceId,
          params,
          query,
          body,
        });
        if (result.raw) return reply;
        reply.status(result.status ?? status);
        if ((result.status ?? status) === 204) return reply.send();
        return reply.send({ data: result.data, meta: { requestId, ...(result.meta ?? {}) } });
      } catch (err) {
        if (err instanceof ZodError) {
          const e = badRequest("Request parameters are invalid", fieldErrorsOf(err));
          return sendError(reply, requestId, e);
        }
        if (err instanceof ApiError) return sendError(reply, requestId, err);
        req.log.error(
          { err: err instanceof Error ? err.message : String(err), requestId },
          "unhandled error",
        );
        return sendError(
          reply,
          requestId,
          new ApiError(
            500,
            "internal_error",
            "Something went wrong. Try again or use the request ID when reporting the issue.",
          ),
        );
      }
    },
  });
}

export function sendError(reply: FastifyReply, requestId: string, e: ApiError): FastifyReply {
  if (e.retryAfterSeconds) reply.header("retry-after", String(e.retryAfterSeconds));
  return reply.status(e.status).send({
    error: {
      code: e.code,
      message: e.message,
      requestId,
      ...(e.fieldErrors ? { fieldErrors: e.fieldErrors } : {}),
      ...(e.retryAfterSeconds ? { retryAfterSeconds: e.retryAfterSeconds } : {}),
    },
  });
}
