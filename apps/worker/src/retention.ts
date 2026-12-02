import { and, lt, or, isNotNull } from "drizzle-orm";
import {
  authNonces,
  healthSnapshots,
  idempotencyKeys,
  sessions,
  webhookDeliveries,
  type Db,
} from "@tallyback/database";

export const RETENTION = {
  /** Webhook delivery attempts are kept for 30 days. */
  webhookDeliveriesMs: 30 * 86_400_000,
  /** Health samples older than this are dropped; the latest sample per chain is always newer in practice. */
  healthSamplesMs: 7 * 86_400_000,
  /** Expired credentials are removed after a day, so recent expiry stays diagnosable. */
  expiredCredentialMs: 86_400_000,
} as const;

export interface PruneResult {
  webhookDeliveries: number;
  healthSnapshots: number;
  idempotencyKeys: number;
  sessions: number;
  authNonces: number;
}

/**
 * Deletes data past its documented retention. Order matters: sessions reference their sign-in nonce, so
 * they go first. Nothing here touches invoices, deposits, operations, the outbox or evidence.
 */
export async function pruneExpired(db: Db, now: Date): Promise<PruneResult> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const del = async (p: Promise<unknown[]>) => (await p).length;
  const credCutoff = ago(RETENTION.expiredCredentialMs);
  return {
    webhookDeliveries: await del(
      db
        .delete(webhookDeliveries)
        .where(lt(webhookDeliveries.attemptedAt, ago(RETENTION.webhookDeliveriesMs)))
        .returning({ w: webhookDeliveries.webhookId }),
    ),
    healthSnapshots: await del(
      db
        .delete(healthSnapshots)
        .where(lt(healthSnapshots.sampledAt, ago(RETENTION.healthSamplesMs)))
        .returning({ i: healthSnapshots.id }),
    ),
    idempotencyKeys: await del(
      db
        .delete(idempotencyKeys)
        .where(lt(idempotencyKeys.expiresAt, credCutoff))
        .returning({ k: idempotencyKeys.key }),
    ),
    sessions: await del(
      db
        .delete(sessions)
        .where(
          or(
            lt(sessions.expiresAt, credCutoff),
            lt(sessions.absoluteExpiresAt, credCutoff),
            and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, credCutoff)),
          ),
        )
        .returning({ t: sessions.tokenHash }),
    ),
    authNonces: await del(
      db
        .delete(authNonces)
        .where(lt(authNonces.expiresAt, credCutoff))
        .returning({ h: authNonces.hash }),
    ),
  };
}
