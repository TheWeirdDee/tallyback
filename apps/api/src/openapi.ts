import { z, type ZodType } from "zod";
import { registry, type AuthMode } from "./lib/route";
import { errorEnvelope, meta } from "./lib/schemas";

type Json = Record<string, unknown>;

const schemaOf = (s: ZodType, io: "input" | "output"): Json => {
  const j = z.toJSONSchema(s, { io, unrepresentable: "any", target: "draft-2020-12" }) as Json;
  delete j.$schema;
  return j;
};

function securityOf(auth: AuthMode): Json[] {
  if (auth === "public") return [];
  if (auth === "session" || auth === "owner") return [{ cookieAuth: [] }];
  return [{ cookieAuth: [] }, { bearerAuth: [] }];
}

function paramsFrom(s: ZodType | undefined, where: "path" | "query"): Json[] {
  if (!s) return [];
  const j = schemaOf(s, "input") as { properties?: Record<string, Json>; required?: string[] };
  return Object.entries(j.properties ?? {}).map(([name, schema]) => ({
    name,
    in: where,
    required: where === "path" ? true : (j.required ?? []).includes(name),
    schema,
  }));
}

export function buildOpenApi(info: { title: string; version: string; serverUrl: string }): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const r of registry) {
    const path = r.path;
    const method = r.method.toLowerCase();
    const isRaw = r.response instanceof z.ZodUnknown;
    const op: Json = {
      summary: r.summary,
      tags: r.tags,
      operationId: `${method}${path.replace(/[{}]/g, "").replace(/[^A-Za-z0-9]+/g, "_")}`,
      security: securityOf(r.auth),
      parameters: [
        ...paramsFrom(r.params, "path"),
        ...paramsFrom(r.query, "query"),
        ...(r.headers ?? []).map((h) => ({
          name: h.name,
          in: "header",
          required: h.required,
          description: h.description,
          schema: { type: "string" },
        })),
      ],
      responses: {
        [String(r.status)]:
          r.status === 204
            ? { description: "No content" }
            : isRaw
              ? { description: "File or stream" }
              : {
                  description: "Success",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          data: schemaOf(r.response, "output"),
                          meta: schemaOf(meta, "output"),
                        },
                        required: ["data", "meta"],
                      },
                    },
                  },
                },
        "400": {
          description: "Invalid request",
          content: { "application/json": { schema: schemaOf(errorEnvelope, "output") } },
        },
        ...(r.auth === "public"
          ? {}
          : {
              "401": { description: "Not authenticated" },
              "403": { description: "Forbidden" },
              "404": { description: "Not found or not in your workspace" },
            }),
        "429": { description: "Rate limited; see Retry-After" },
      },
    };
    if (r.body)
      op.requestBody = {
        required: true,
        content: { "application/json": { schema: schemaOf(r.body, "input") } },
      };
    (paths[path] ??= {})[method] = op;
  }
  paths["/healthz"] = {
    get: {
      summary: "Process liveness",
      tags: ["System"],
      responses: { "200": { description: "Alive" } },
    },
  };
  paths["/readyz"] = {
    get: {
      summary: "Readiness: database reachable and indexer fresh",
      tags: ["System"],
      responses: { "200": { description: "Ready" }, "503": { description: "Not ready" } },
    },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: info.title,
      version: info.version,
      description:
        "Tallyback API. Testnet only. The server never signs or spends: every financial action is an unsigned transaction for the user's wallet.",
    },
    servers: [{ url: info.serverUrl }],
    paths: Object.fromEntries(
      Object.entries(paths).map(([p, v]) => [
        p === "/healthz" || p === "/readyz" ? p : `/api/v1${p}`,
        v,
      ]),
    ),
    components: {
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "tb_session",
          description:
            "Wallet session from POST /auth/verify. Mutations also need X-CSRF-Token and a matching Origin.",
        },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Scoped API key: tbk_<prefix>_<secret>.",
        },
      },
    },
  };
}
