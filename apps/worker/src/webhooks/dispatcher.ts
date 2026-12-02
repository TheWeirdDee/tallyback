import { createHash, randomUUID } from "node:crypto";
import { and, eq, lte, or, isNull, sql } from "drizzle-orm";
import { Agent, request } from "undici";
import { outbox, webhookDeliveries, webhookTargets, webhooks, type Db } from "@tallyback/database";
import {
  SIGNATURE_HEADER,
  UnsafeUrlError,
  decryptSecret,
  resolveSafeTarget,
  signWebhook,
  type UrlPolicy,
} from "@tallyback/shared/node";
import type { Logger } from "../log";

/** Retry schedule: 30s, 2m, 10m, 1h, 6h, 24h, with +/-20% jitter. One initial try plus six retries. */
export const RETRY_DELAYS_SECONDS = [30, 120, 600, 3600, 21_600, 86_400] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1;
const LEASE_SECONDS = 60;
const MAX_RESPONSE_BYTES = 8 * 1024;

export interface DispatcherDeps {
  db: Db;
  encryptionKey: string;
  log: Logger;
  urlPolicy: UrlPolicy;
  timeoutMs: number;
  now?: () => Date;
  random?: () => number;
}

export function nextDelaySeconds(failedAttempts: number, random = Math.random): number | null {
  if (failedAttempts > RETRY_DELAYS_SECONDS.length) return null;
  const base = RETRY_DELAYS_SECONDS[failedAttempts - 1]!;
  const jitter = 1 + (random() * 0.4 - 0.2);
  return Math.round(base * jitter);
}

/** Canonical request body. Field order is fixed so a redelivery carries identical bytes. */
export function buildBody(ev: {
  eventId: string;
  type: string;
  schemaVersion: number;
  createdAt: Date;
  workspaceId: string;
  payload: unknown;
}): string {
  return JSON.stringify({
    id: ev.eventId,
    type: ev.type,
    version: ev.schemaVersion,
    createdAt: ev.createdAt.toISOString(),
    workspaceId: ev.workspaceId,
    data: ev.payload,
  });
}

interface Outcome {
  statusCode: number | null;
  category: string | null;
  digest: string | null;
  ok: boolean;
}

async function postOnce(
  deps: DispatcherDeps,
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<Outcome> {
  let target;
  try {
    target = await resolveSafeTarget(url, deps.urlPolicy);
  } catch (e) {
    const cat = e instanceof UnsafeUrlError ? `ssrf_${e.category}` : "dns";
    return { statusCode: null, category: cat, digest: null, ok: false };
  }
  // Pin the connection to the address validated above: no second DNS lookup can rebind it.
  const agent = new Agent({
    connect: {
      lookup: (_host, opts, cb) => {
        const entry = { address: target.address, family: target.family };
        if ((opts as { all?: boolean }).all)
          (cb as unknown as (e: null, a: unknown[]) => void)(null, [entry]);
        else cb(null, entry.address, entry.family);
      },
      timeout: deps.timeoutMs,
    },
    headersTimeout: deps.timeoutMs,
    bodyTimeout: deps.timeoutMs,
  });
  try {
    const res = await request(target.url, {
      method: "POST",
      headers,
      body,
      dispatcher: agent,
      maxRedirections: 0,
      signal: AbortSignal.timeout(deps.timeoutMs),
    } as never);
    // Read a bounded prefix only, then discard. Response bodies are never stored.
    const hash = createHash("sha256");
    let read = 0;
    for await (const chunk of res.body) {
      read += (chunk as Buffer).length;
      if (read <= MAX_RESPONSE_BYTES) hash.update(chunk as Buffer);
      else break;
    }
    res.body.destroy();
    const code = res.statusCode;
    const ok = code >= 200 && code < 300;
    return {
      statusCode: code,
      category: ok
        ? null
        : code >= 500
          ? "http_5xx"
          : code >= 300 && code < 400
            ? "redirect_not_followed"
            : "http_4xx",
      digest: hash.digest("hex"),
      ok,
    };
  } catch (e) {
    const msg = e instanceof Error ? `${e.name} ${e.message}`.toLowerCase() : "";
    const category =
      msg.includes("timeout") || msg.includes("abort")
        ? "timeout"
        : msg.includes("certificate") || msg.includes("tls")
          ? "tls"
          : "connection";
    return { statusCode: null, category, digest: null, ok: false };
  } finally {
    await agent.close().catch(() => undefined);
  }
}

/** Delivers due webhook targets. Returns the number of attempts made. */
export async function dispatchDue(deps: DispatcherDeps, batch = 10): Promise<number> {
  const now = deps.now?.() ?? new Date();
  const leased = await deps.db.transaction(async (tx) => {
    const due = await tx
      .select()
      .from(webhookTargets)
      .where(
        and(
          eq(webhookTargets.status, "PENDING"),
          lte(webhookTargets.nextAttemptAt, now),
          or(isNull(webhookTargets.lockedUntil), lte(webhookTargets.lockedUntil, now)),
        ),
      )
      .orderBy(webhookTargets.nextAttemptAt)
      .limit(batch)
      .for("update", { skipLocked: true });
    for (const t of due) {
      await tx
        .update(webhookTargets)
        .set({ lockedUntil: new Date(now.getTime() + LEASE_SECONDS * 1000) })
        .where(
          and(eq(webhookTargets.webhookId, t.webhookId), eq(webhookTargets.eventId, t.eventId)),
        );
    }
    return due;
  });

  let attempts = 0;
  for (const t of leased) {
    attempts++;
    const hook = (
      await deps.db.select().from(webhooks).where(eq(webhooks.id, t.webhookId)).limit(1)
    )[0];
    const ev = (
      await deps.db.select().from(outbox).where(eq(outbox.eventId, t.eventId)).limit(1)
    )[0];
    const key = { webhookId: t.webhookId, eventId: t.eventId };
    if (!hook || !hook.active || !ev) {
      await deps.db
        .update(webhookTargets)
        .set({ status: "DROPPED", lockedUntil: null })
        .where(
          and(eq(webhookTargets.webhookId, key.webhookId), eq(webhookTargets.eventId, key.eventId)),
        );
      continue;
    }
    const body = buildBody(ev);
    const ts = Math.floor(now.getTime() / 1000);
    const secret = decryptSecret(hook.secretEnc, deps.encryptionKey);
    const prior = await deps.db
      .select({ max: sql<number>`coalesce(max(${webhookDeliveries.attempt}), 0)` })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.webhookId, key.webhookId),
          eq(webhookDeliveries.eventId, key.eventId),
        ),
      );
    const attemptNo = Number(prior[0]?.max ?? 0) + 1;
    const requestId = randomUUID();
    const outcome = await postOnce(deps, hook.url, body, {
      "content-type": "application/json",
      "user-agent": "Tallyback-Webhooks/1",
      [SIGNATURE_HEADER]: signWebhook(secret, body, ts),
      "tallyback-event-id": ev.eventId,
      "tallyback-event-type": ev.type,
      "tallyback-delivery-attempt": String(attemptNo),
      "tallyback-request-id": requestId,
    });

    const failures = t.attempts + 1;
    const delay = outcome.ok ? null : nextDelaySeconds(failures, deps.random);
    const nextAt = delay === null ? null : new Date(now.getTime() + delay * 1000);
    await deps.db.transaction(async (tx) => {
      await tx.insert(webhookDeliveries).values({
        webhookId: key.webhookId,
        eventId: key.eventId,
        attempt: attemptNo,
        requestId,
        statusCode: outcome.statusCode,
        errorCategory: outcome.category,
        attemptedAt: now,
        nextAttemptAt: nextAt,
        responseDigest: outcome.digest,
      });
      await tx
        .update(webhookTargets)
        .set(
          outcome.ok
            ? { status: "DELIVERED", attempts: failures, deliveredAt: now, lockedUntil: null }
            : delay === null
              ? { status: "FAILED", attempts: failures, lockedUntil: null }
              : {
                  status: "PENDING",
                  attempts: failures,
                  nextAttemptAt: nextAt!,
                  lockedUntil: null,
                },
        )
        .where(
          and(eq(webhookTargets.webhookId, key.webhookId), eq(webhookTargets.eventId, key.eventId)),
        );
      if (outcome.ok) {
        await tx
          .update(webhooks)
          .set({ lastVerifiedAt: now })
          .where(eq(webhooks.id, key.webhookId));
      }
    });
    deps.log.info(
      {
        webhookId: key.webhookId,
        eventId: key.eventId,
        attempt: attemptNo,
        ok: outcome.ok,
        status: outcome.statusCode,
        category: outcome.category,
      },
      "webhook attempt",
    );
  }
  return attempts;
}
