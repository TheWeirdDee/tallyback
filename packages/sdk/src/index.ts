import createClient, { type Client } from "openapi-fetch";
import type { components, paths } from "./generated/schema";

export type { paths, components };
export {
  signWebhook,
  verifyWebhook,
  SIGNATURE_HEADER,
  SIGNATURE_TOLERANCE_SECONDS,
} from "@tallyback/shared/node";
export type { VerifyResult } from "@tallyback/shared/node";

export interface TallybackOptions {
  /** API origin, e.g. https://api.example.com. The /api/v1 prefix is added for you. */
  baseUrl: string;
  /** Scoped API key: tbk_<prefix>_<secret>. Sent as a Bearer token; never as a cookie. */
  apiKey: string;
  fetch?: typeof fetch;
}

export class TallybackApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId: string | undefined,
    readonly fieldErrors?: Record<string, string>,
  ) {
    super(message);
    this.name = "TallybackApiError";
  }
}

interface ErrorBody {
  error?: {
    code?: string;
    message?: string;
    requestId?: string;
    fieldErrors?: Record<string, string>;
  };
}

function raise(status: number, body: unknown): never {
  const e = (body as ErrorBody | undefined)?.error;
  throw new TallybackApiError(
    status,
    e?.code ?? "unknown_error",
    e?.message ?? "Request failed",
    e?.requestId,
    e?.fieldErrors,
  );
}

/** 8 to 128 printable ASCII characters. Reuse the same key to safely retry a draft creation. */
export function newIdempotencyKey(): string {
  return `tb-${crypto.randomUUID()}`;
}

export type DraftInput = NonNullable<
  paths["/api/v1/workspaces/{wid}/invoices"]["post"]["requestBody"]
>["content"]["application/json"];

/**
 * Typed client generated from the OpenAPI document. It can create drafts, read status and records and
 * verify webhooks. It cannot sign or spend: registration and cancellation return unsigned transactions
 * that the merchant's wallet must sign.
 */
export function createTallyback(opts: TallybackOptions) {
  const client: Client<paths> = createClient<paths>({
    baseUrl: opts.baseUrl.replace(/\/$/, ""),
    headers: { authorization: `Bearer ${opts.apiKey}` },
    fetch: opts.fetch,
  });

  async function unwrap<T>(
    p: Promise<{ data?: T; error?: unknown; response: Response }>,
  ): Promise<T> {
    const r = await p;
    if (r.error !== undefined || !r.response.ok) raise(r.response.status, r.error);
    return r.data as T;
  }

  return {
    raw: client,

    /** Creates a draft and returns the unsigned registration transaction for the merchant to sign. */
    createDraft(
      workspaceId: string,
      input: DraftInput,
      idempotencyKey: string = newIdempotencyKey(),
    ) {
      return unwrap(
        client.POST("/api/v1/workspaces/{wid}/invoices", {
          params: { path: { wid: workspaceId }, header: { "Idempotency-Key": idempotencyKey } },
          body: input,
        }),
      );
    },
    getInvoice(workspaceId: string, id: string) {
      return unwrap(
        client.GET("/api/v1/workspaces/{wid}/invoices/{id}", {
          params: { path: { wid: workspaceId, id } },
        }),
      );
    },
    listInvoices(
      workspaceId: string,
      query: { status?: string; limit?: number; cursor?: string; search?: string } = {},
    ) {
      return unwrap(
        client.GET("/api/v1/workspaces/{wid}/invoices", {
          params: { path: { wid: workspaceId }, query: query as never },
        }),
      );
    },
    listPayments(workspaceId: string, query: { limit?: number; cursor?: string } = {}) {
      return unwrap(
        client.GET("/api/v1/workspaces/{wid}/payments", {
          params: { path: { wid: workspaceId }, query },
        }),
      );
    },
    /** Attaches a registration transaction hash. A hint only: chain state stays authoritative. */
    attachRegistration(workspaceId: string, id: string, txHash: string) {
      return unwrap(
        client.POST("/api/v1/workspaces/{wid}/invoices/{id}/registration", {
          params: { path: { wid: workspaceId, id } },
          body: { txHash },
        }),
      );
    },
    /** Streams the CSV export as text. */
    async exportCsv(
      workspaceId: string,
      type: "invoices" | "payments" | "refunds",
    ): Promise<string> {
      const f = opts.fetch ?? fetch;
      const res = await f(
        `${opts.baseUrl.replace(/\/$/, "")}/api/v1/workspaces/${workspaceId}/export?type=${type}`,
        { headers: { authorization: `Bearer ${opts.apiKey}` } },
      );
      if (!res.ok) raise(res.status, await res.json().catch(() => undefined));
      return res.text();
    },
  };
}
