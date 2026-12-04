import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  outbox,
  users,
  webhookDeliveries,
  webhookTargets,
  webhooks,
  workspaces,
  type DbHandle,
} from "@tallyback/database";
import { encryptSecret } from "@tallyback/shared/node";
import {
  MAX_ATTEMPTS,
  RETRY_DELAYS_SECONDS,
  buildBody,
  dispatchDue,
  nextDelaySeconds,
} from "../src/webhooks/dispatcher";
import { createLogger } from "../src/log";
import { createTestDb, startReceiver } from "./helpers";

const KEY = "ab".repeat(32);
let db: DbHandle;
let drop: () => Promise<void>;
let ws: string;

beforeAll(async () => {
  const t = await createTestDb("tb_disp");
  db = t.handle;
  drop = t.drop;
  const [u] = await db.db
    .insert(users)
    .values({ wallet: "0x" + "1".repeat(40) })
    .returning();
  const [w] = await db.db
    .insert(workspaces)
    .values({ ownerId: u!.id, name: "D", slug: "d-ws" })
    .returning();
  ws = w!.id;
});
afterAll(async () => drop?.());

async function seed(url: string, eventId: string) {
  const [h] = await db.db
    .insert(webhooks)
    .values({ workspaceId: ws, url, events: ["*"], secretEnc: encryptSecret("s", KEY) })
    .returning();
  await db.db.insert(outbox).values({
    eventId,
    workspaceId: ws,
    type: "invoice.settled",
    sourceRefs: {},
    payload: { invoiceId: "0x1" },
  });
  // Due one second ago. The column defaults to Postgres now() (microseconds) while the dispatcher compares
  // with a millisecond JS Date, so a target seeded in the same millisecond was intermittently not yet due.
  await db.db
    .insert(webhookTargets)
    .values({ webhookId: h!.id, eventId, nextAttemptAt: new Date(Date.now() - 1000) });
  return h!.id;
}

describe("retry schedule", () => {
  it("follows 30s, 2m, 10m, 1h, 6h, 24h with bounded jitter and stops after six retries", () => {
    expect(RETRY_DELAYS_SECONDS).toEqual([30, 120, 600, 3600, 21_600, 86_400]);
    expect(MAX_ATTEMPTS).toBe(7);
    for (let failed = 1; failed <= 6; failed++) {
      const base = RETRY_DELAYS_SECONDS[failed - 1]!;
      const lo = nextDelaySeconds(failed, () => 0)!;
      const hi = nextDelaySeconds(failed, () => 1)!;
      expect(lo).toBeGreaterThanOrEqual(Math.floor(base * 0.8));
      expect(hi).toBeLessThanOrEqual(Math.ceil(base * 1.2));
    }
    expect(nextDelaySeconds(7)).toBeNull();
  });
  it("serialises a stable body regardless of when it is delivered", () => {
    const ev = {
      eventId: "e1",
      type: "invoice.settled",
      schemaVersion: 1,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      workspaceId: "w",
      payload: { a: 1 },
    };
    expect(buildBody(ev)).toBe(buildBody({ ...ev }));
    expect(JSON.parse(buildBody(ev))).toEqual({
      id: "e1",
      type: "invoice.settled",
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      workspaceId: "w",
      data: { a: 1 },
    });
  });
});

describe("dispatcher", () => {
  it("blocks private destinations under the production policy and never connects", async () => {
    const r = await startReceiver();
    const id = await seed(r.url, "evt-ssrf");
    await dispatchDue({
      db: db.db,
      encryptionKey: KEY,
      log: createLogger("silent"),
      urlPolicy: {},
      timeoutMs: 2000,
    });
    expect(r.received).toHaveLength(0);
    const rows = await db.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.errorCategory).toMatch(/^ssrf_/);
    await r.close();
  });

  it("does not follow redirects", async () => {
    const r = await startReceiver([302]);
    const id = await seed(r.url, "evt-redirect");
    await dispatchDue({
      db: db.db,
      encryptionKey: KEY,
      log: createLogger("silent"),
      urlPolicy: { allowPrivateNetworks: true, allowInsecure: true },
      timeoutMs: 2000,
    });
    const rows = await db.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, id));
    expect(rows[0]!.statusCode).toBe(302);
    expect(rows[0]!.errorCategory).toBe("redirect_not_followed");
    expect(r.received).toHaveLength(1);
    await r.close();
  });

  it("marks a target failed after the retry budget is exhausted", async () => {
    const r = await startReceiver(Array(10).fill(500));
    const id = await seed(r.url, "evt-exhaust");
    const deps = {
      db: db.db,
      encryptionKey: KEY,
      log: createLogger("silent"),
      urlPolicy: { allowPrivateNetworks: true, allowInsecure: true },
      timeoutMs: 2000,
    };
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
      await db.db
        .update(webhookTargets)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(webhookTargets.webhookId, id));
      await dispatchDue(deps);
    }
    const t = (
      await db.db.select().from(webhookTargets).where(eq(webhookTargets.webhookId, id))
    )[0]!;
    expect(t.status).toBe("FAILED");
    expect(r.received).toHaveLength(MAX_ATTEMPTS);
    const deliveries = await db.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, id));
    expect(deliveries.map((d) => d.attempt).sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await r.close();
  });
});
