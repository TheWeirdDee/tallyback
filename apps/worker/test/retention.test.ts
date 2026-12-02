import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  authNonces,
  healthSnapshots,
  idempotencyKeys,
  outbox,
  sessions,
  users,
  webhookDeliveries,
  webhooks,
  workspaces,
  type DbHandle,
} from "@tallyback/database";
import { encryptSecret } from "@tallyback/shared/node";
import { pruneExpired } from "../src/retention";
import { createTestDb } from "./helpers";

let db: DbHandle;
let drop: () => Promise<void>;
const NOW = new Date("2026-12-02T12:00:00Z");
const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

beforeAll(async () => {
  const t = await createTestDb("tb_retention");
  db = t.handle;
  drop = t.drop;
});
afterAll(async () => drop?.());

describe("retention", () => {
  it("deletes only data past its documented retention", async () => {
    const [u] = await db.db
      .insert(users)
      .values({ wallet: "0x" + "2".repeat(40) })
      .returning();
    const [w] = await db.db
      .insert(workspaces)
      .values({ ownerId: u!.id, name: "R", slug: "r-ws" })
      .returning();
    const [h] = await db.db
      .insert(webhooks)
      .values({
        workspaceId: w!.id,
        url: "https://example.com/h",
        events: ["*"],
        secretEnc: encryptSecret("s", "ab".repeat(32)),
      })
      .returning();
    for (const id of ["e-old", "e-new"])
      await db.db.insert(outbox).values({
        eventId: id,
        workspaceId: w!.id,
        type: "invoice.settled",
        sourceRefs: {},
        payload: {},
      });
    await db.db.insert(webhookDeliveries).values([
      {
        webhookId: h!.id,
        eventId: "e-old",
        attempt: 1,
        requestId: "r1",
        statusCode: 200,
        attemptedAt: days(31),
      },
      {
        webhookId: h!.id,
        eventId: "e-new",
        attempt: 1,
        requestId: "r2",
        statusCode: 200,
        attemptedAt: days(29),
      },
    ]);
    await db.db.insert(healthSnapshots).values([
      { chainId: 84532n, ok: true, data: {}, sampledAt: days(8) },
      { chainId: 84532n, ok: true, data: {}, sampledAt: days(1) },
    ]);
    await db.db.insert(idempotencyKeys).values([
      {
        workspaceId: w!.id,
        key: "old-key-0001",
        method: "POST",
        path: "/x",
        requestHash: "h",
        expiresAt: days(2),
      },
      {
        workspaceId: w!.id,
        key: "new-key-0001",
        method: "POST",
        path: "/x",
        requestHash: "h",
        expiresAt: new Date(NOW.getTime() + 86_400_000),
      },
    ]);
    await db.db.insert(authNonces).values([
      { hash: "n-old", domain: "x", expiresAt: days(2), issuedAt: days(2) },
      { hash: "n-new", domain: "x", expiresAt: new Date(NOW.getTime() + 300_000) },
    ]);
    await db.db.insert(sessions).values([
      {
        tokenHash: "s-old",
        userId: u!.id,
        nonceHash: "n-old",
        csrfHash: "c",
        expiresAt: days(3),
        absoluteExpiresAt: days(1.5),
      },
      {
        tokenHash: "s-new",
        userId: u!.id,
        nonceHash: "n-new",
        csrfHash: "c",
        expiresAt: new Date(NOW.getTime() + 86_400_000),
        absoluteExpiresAt: new Date(NOW.getTime() + 5 * 86_400_000),
      },
    ]);

    const r = await pruneExpired(db.db, NOW);
    expect(r).toEqual({
      webhookDeliveries: 1,
      healthSnapshots: 1,
      idempotencyKeys: 1,
      sessions: 1,
      authNonces: 1,
    });
    expect((await db.db.select().from(webhookDeliveries)).map((d) => d.eventId)).toEqual(["e-new"]);
    expect((await db.db.select().from(sessions)).map((s) => s.tokenHash)).toEqual(["s-new"]);
    expect((await db.db.select().from(authNonces)).map((n) => n.hash)).toEqual(["n-new"]);
    // Idempotent.
    expect(await pruneExpired(db.db, NOW)).toEqual({
      webhookDeliveries: 0,
      healthSnapshots: 0,
      idempotencyKeys: 0,
      sessions: 0,
      authNonces: 0,
    });
  });
});
