/** Thin typed wrapper over the Tallyback API using the first-party session cookie and CSRF header. */
export interface ApiErrorBody {
  code: string;
  message: string;
  requestId?: string;
  fieldErrors?: Record<string, string>;
  retryAfterSeconds?: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {
    super(body.message);
  }
  get requestId(): string | undefined {
    return this.body.requestId;
  }
  get fieldErrors(): Record<string, string> {
    return this.body.fieldErrors ?? {};
  }
}

function csrf(): string | undefined {
  if (typeof document === "undefined") return undefined;
  return /(?:^|; )tb_csrf=([^;]+)/.exec(document.cookie)?.[1];
}

export interface Envelope<T> {
  data: T;
  meta: { requestId: string; nextCursor?: string; asOf?: string; [k: string]: unknown };
}

export async function api<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  opts: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<Envelope<T>> {
  const headers: Record<string, string> = { accept: "application/json", ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET") {
    const t = csrf();
    if (t) headers["x-csrf-token"] = t;
  }
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      headers,
      credentials: "include",
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
    });
  } catch {
    throw new ApiError(0, {
      code: "network",
      message: "We could not reach the server. Check your connection and try again.",
    });
  }
  if (res.status === 204)
    return { data: null as T, meta: { requestId: res.headers.get("x-request-id") ?? "" } };
  let json: { data?: T; meta?: Envelope<T>["meta"]; error?: ApiErrorBody } | null = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok || !json || json.error) {
    throw new ApiError(
      res.status,
      json?.error ?? {
        code: "unknown",
        message: "Something went wrong. Try again or use the request ID when reporting the issue.",
        requestId: res.headers.get("x-request-id") ?? undefined,
      },
    );
  }
  return json as Envelope<T>;
}

export const newKey = () => `web-${crypto.randomUUID()}`;
