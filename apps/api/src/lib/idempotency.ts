import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { idempotencyKeys, type Db } from "@tallyback/database";
import { canonicalJson } from "@tallyback/shared";
import { badRequest, conflict } from "./errors";

const KEY_RE = /^[\x21-\x7e]{8,128}$/;
const TTL_MS = 7 * 24 * 3600 * 1000;

export function parseIdempotencyKey(v: string | string[] | undefined): string {
  if (typeof v !== "string" || !KEY_RE.test(v)) {
    throw badRequest(
      "An Idempotency-Key header of 8 to 128 printable ASCII characters is required",
      {
        "idempotency-key": "Required, 8 to 128 printable ASCII characters.",
      },
    );
  }
  return v;
}

export function requestHash(method: string, path: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method}\n${path}\n${canonicalJson(body)}`)
    .digest("hex");
}

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Runs `fn` at most once per (workspace, key, method, path). The key row and the response are written
 * in one transaction, and the unique key makes a concurrent duplicate wait for the first to commit, so
 * simultaneous identical requests create exactly one resource and the second receives the original.
 */
export async function withIdempotency<T extends Record<string, unknown>>(
  db: Db,
  args: { workspaceId: string; key: string; method: string; path: string; hash: string },
  fn: (tx: Tx) => Promise<{ status: number; body: T; resourceId?: string }>,
): Promise<IdempotentResult<T>> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(idempotencyKeys)
      .values({
        workspaceId: args.workspaceId,
        key: args.key,
        method: args.method,
        path: args.path,
        requestHash: args.hash,
        expiresAt: new Date(Date.now() + TTL_MS),
      })
      .onConflictDoNothing()
      .returning({ key: idempotencyKeys.key });
    if (inserted.length === 0) {
      const existing = (
        await tx
          .select()
          .from(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.workspaceId, args.workspaceId),
              eq(idempotencyKeys.key, args.key),
              eq(idempotencyKeys.method, args.method),
              eq(idempotencyKeys.path, args.path),
            ),
          )
          .limit(1)
      )[0]!;
      if (existing.requestHash !== args.hash) {
        throw conflict(
          "idempotency_key_reused",
          "This Idempotency-Key was already used with a different request.",
        );
      }
      return {
        status: existing.responseStatus ?? 200,
        body: existing.responseBody as T,
        replayed: true,
      };
    }
    const result = await fn(tx);
    await tx
      .update(idempotencyKeys)
      .set({
        responseStatus: result.status,
        responseBody: result.body,
        resourceId: result.resourceId ?? null,
      })
      .where(
        and(
          eq(idempotencyKeys.workspaceId, args.workspaceId),
          eq(idempotencyKeys.key, args.key),
          eq(idempotencyKeys.method, args.method),
          eq(idempotencyKeys.path, args.path),
        ),
      );
    return { status: result.status, body: result.body, replayed: false };
  });
}
