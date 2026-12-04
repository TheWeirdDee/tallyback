import { and, eq, sql } from "drizzle-orm";
import { keccak256, type Address, type PublicClient } from "viem";
import { checkpoints, createDb, invoices, type DbHandle } from "@tallyback/database";
import { projectionDirty } from "@tallyback/database";
import { LASNA_ID, PAYMENT_CHAINS, type DeploymentManifest } from "@tallyback/shared";
import { decodeCoordinatorLog, decodeEscrowLog } from "@tallyback/shared/events";
import type { UrlPolicy } from "@tallyback/shared/node";
import { dispatchDue } from "./webhooks/dispatcher";
import { pruneExpired } from "./retention";
import { sampleChain, recordHealth } from "./health";
import type { Logger } from "./log";
import { drainDirty, type ProjectorDeps } from "./projector";
import { type ChainHeads, makeClient, parsePolicy } from "./rpc";
import { scanOnce, updateFinality, type StreamSpec } from "./scanner";

export interface WorkerOptions {
  databaseUrl: string;
  manifest: DeploymentManifest;
  rpc: { base: string; unichain: string; lasna: string };
  confirmation: { base: string; unichain: string };
  pollMs: number;
  logRange: number;
  encryptionKey: string;
  urlPolicy: UrlPolicy;
  webhookTimeoutMs: number;
  log: Logger;
  /** Existing DB handle (tests). When omitted a pool is created and closed on stop. */
  db?: DbHandle;
  healthEveryMs?: number;
  /** Public address of the keeper wallet, sampled for health. */
  keeperAddress?: Address;
}

export interface RunningWorker {
  stop(): Promise<void>;
  /** Runs one full cycle (scan every stream, project, dispatch). Used by tests and the CLI. */
  cycle(): Promise<void>;
  /** Scans until every stream reaches its chain head and the dirty queue is empty. */
  catchUp(maxRounds?: number): Promise<void>;
  heads: Map<number, ChainHeads>;
  clients: Map<number, PublicClient>;
}

/** Verifies that each configured chain and contract is exactly what the manifest says. */
export async function verifyDeployment(
  clients: Map<number, PublicClient>,
  manifest: DeploymentManifest,
  log: Logger,
): Promise<void> {
  const checks: [number, string, Address, string][] = [
    [
      LASNA_ID,
      "coordinator",
      manifest.lasna.coordinator.address as Address,
      manifest.lasna.coordinator.runtimeCodeHash,
    ],
    [
      manifest.base.chainId,
      "base escrow",
      manifest.base.escrow.address as Address,
      manifest.base.escrow.runtimeCodeHash,
    ],
    [
      manifest.unichain.chainId,
      "unichain escrow",
      manifest.unichain.escrow.address as Address,
      manifest.unichain.escrow.runtimeCodeHash,
    ],
  ];
  for (const [chainId, label, address, hash] of checks) {
    const client = clients.get(chainId)!;
    const id = await client.getChainId();
    if (id !== chainId)
      throw new Error(`RPC for ${label} reports chain ${id}, expected ${chainId}`);
    const code = await client.getCode({ address });
    if (!code || code === "0x") throw new Error(`No contract code at ${label} ${address}`);
    if (keccak256(code).toLowerCase() !== hash.toLowerCase()) {
      throw new Error(`Runtime code at ${label} ${address} does not match the manifest`);
    }
  }
  log.info("deployment verified against manifest");
}

export async function startWorker(opts: WorkerOptions): Promise<RunningWorker> {
  const { manifest, log } = opts;
  const owned = !opts.db;
  const handle = opts.db ?? createDb(opts.databaseUrl, { max: 8 });
  const db = handle.db;

  const clients = new Map<number, PublicClient>([
    [LASNA_ID, makeClient(LASNA_ID, opts.rpc.lasna)],
    [PAYMENT_CHAINS[0].id, makeClient(PAYMENT_CHAINS[0].id, opts.rpc.base)],
    [PAYMENT_CHAINS[1].id, makeClient(PAYMENT_CHAINS[1].id, opts.rpc.unichain)],
  ]);
  await verifyDeployment(clients, manifest, log);

  const heads = new Map<number, ChainHeads>();
  const unsupportedTag = new Set<string>();
  const policy = new Map<number, ReturnType<typeof parsePolicy>>([
    [PAYMENT_CHAINS[0].id, parsePolicy(opts.confirmation.base)],
    [PAYMENT_CHAINS[1].id, parsePolicy(opts.confirmation.unichain)],
    [LASNA_ID, "included"],
  ]);
  const escrows = new Map<number, string>([
    [manifest.base.chainId, manifest.base.escrow.address],
    [manifest.unichain.chainId, manifest.unichain.escrow.address],
  ]);
  const projector: ProjectorDeps = {
    db,
    policyFor: (c) => policy.get(c) ?? "included",
    headsFor: (c) => heads.get(c) ?? null,
    escrowOf: (c) => escrows.get(c) ?? "",
  };

  const streams: StreamSpec[] = [
    {
      chainId: LASNA_ID,
      stream: "coordinator",
      address: manifest.lasna.coordinator.address as Address,
      deployBlock: BigInt(manifest.lasna.coordinator.deployBlock),
      decode: decodeCoordinatorLog,
    },
    {
      chainId: manifest.base.chainId,
      stream: "escrow",
      address: manifest.base.escrow.address as Address,
      deployBlock: BigInt(manifest.base.escrow.deployBlock),
      decode: decodeEscrowLog,
    },
    {
      chainId: manifest.unichain.chainId,
      stream: "escrow",
      address: manifest.unichain.escrow.address as Address,
      deployBlock: BigInt(manifest.unichain.escrow.deployBlock),
      decode: decodeEscrowLog,
    },
  ];

  async function refreshHeads(chainId: number): Promise<void> {
    const client = clients.get(chainId)!;
    const latest = await client.getBlockNumber({ cacheTime: 0 });
    const tag = async (t: "safe" | "finalized"): Promise<bigint | null> => {
      const key = `${chainId}:${t}`;
      if (unsupportedTag.has(key)) return null;
      try {
        const b = await client.getBlock({ blockTag: t });
        return b.number;
      } catch {
        // Not every chain supports these tags; record that once and report unknown, never assume.
        unsupportedTag.add(key);
        return null;
      }
    };
    const [safe, finalized] = await Promise.all([tag("safe"), tag("finalized")]);
    heads.set(chainId, { latest, safe, finalized });
    await updateFinality(db, chainId, { safe, finalized });
  }

  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let wake: (() => void) | null = null;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  async function scanAll(): Promise<number> {
    let inserted = 0;
    for (const spec of streams) {
      for (let i = 0; i < 50; i++) {
        const r = await scanOnce({
          db,
          client: clients.get(spec.chainId)!,
          spec,
          log,
          range: opts.logRange,
          abiVersion: manifest.abiVersion,
        });
        inserted += r.inserted;
        if (r.reorg) continue;
        if (r.scannedTo >= r.head) break;
      }
    }
    return inserted;
  }

  async function awaitingConfirmation(): Promise<void> {
    // Committed invoices without a settlement event yet are re-projected so a finality advance or a
    // late callback is picked up even when no new chain event arrives.
    const rows = await db
      .select({ id: invoices.onchainId })
      .from(invoices)
      .where(
        and(
          eq(invoices.phase, 3),
          sql`not exists (select 1 from outbox o where o.type = 'invoice.settled' and o.source_refs->>'invoiceId' = ${invoices.onchainId})`,
        ),
      )
      .limit(100);
    for (const r of rows) {
      if (r.id)
        await db.insert(projectionDirty).values({ invoiceOnchainId: r.id }).onConflictDoNothing();
    }
  }

  const dispatcher = {
    db,
    encryptionKey: opts.encryptionKey,
    log,
    urlPolicy: opts.urlPolicy,
    timeoutMs: opts.webhookTimeoutMs,
  };

  async function cycle(): Promise<void> {
    for (const id of [LASNA_ID, ...PAYMENT_CHAINS.map((c) => c.id)]) {
      await refreshHeads(id).catch((e) =>
        log.warn({ chainId: id, err: String(e) }, "head refresh failed"),
      );
    }
    await scanAll();
    await awaitingConfirmation();
    await drainDirty(projector);
    await dispatchDue(dispatcher);
  }

  async function catchUp(maxRounds = 20): Promise<void> {
    for (let i = 0; i < maxRounds; i++) {
      await cycle();
      const dirty = await db.select().from(projectionDirty).limit(1);
      const caughtUp = await Promise.all(
        streams.map(async (s) => {
          const cp = (
            await db
              .select()
              .from(checkpoints)
              .where(
                and(
                  eq(checkpoints.chainId, BigInt(s.chainId)),
                  eq(checkpoints.stream, `${s.stream}:${s.address.toLowerCase()}`),
                ),
              )
              .limit(1)
          )[0];
          return !!cp && cp.lastScannedBlock >= (heads.get(s.chainId)?.latest ?? 0n);
        }),
      );
      if (dirty.length === 0 && caughtUp.every(Boolean)) return;
    }
  }

  const healthEvery = opts.healthEveryMs ?? 15_000;
  let lastHealth = 0;
  let lastPrune = 0;
  async function loop(): Promise<void> {
    while (!stopped) {
      try {
        await cycle();
        if (Date.now() - lastHealth >= healthEvery) {
          lastHealth = Date.now();
          for (const id of [LASNA_ID, ...PAYMENT_CHAINS.map((c) => c.id)]) {
            await recordHealth(
              db,
              await sampleChain(clients.get(id)!, id, manifest, opts.keeperAddress),
              log,
            );
          }
        }
        if (Date.now() - lastPrune >= 3_600_000) {
          lastPrune = Date.now();
          const pruned = await pruneExpired(db, new Date());
          if (Object.values(pruned).some((n) => n > 0))
            log.info({ pruned }, "retention pruned expired data");
        }
      } catch (e) {
        log.error({ err: e instanceof Error ? e.message : String(e) }, "worker cycle failed");
      }
      if (!stopped) await sleep(opts.pollMs);
    }
  }
  running = loop();

  return {
    heads,
    clients,
    cycle,
    catchUp,
    async stop() {
      stopped = true;
      (wake as (() => void) | null)?.();
      await running;
      if (owned) await handle.close();
    },
  };
}
