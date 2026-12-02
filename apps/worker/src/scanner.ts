import { and, eq, gt, sql } from "drizzle-orm";
import type { Address, Hex, PublicClient } from "viem";
import {
  chainEvents,
  checkpoints,
  projectionConflicts,
  projectionDirty,
  scannedBlocks,
  type Db,
} from "@tallyback/database";
import type { DecodedEvent } from "@tallyback/shared/events";
import type { Logger } from "./log";

export interface StreamSpec {
  chainId: number;
  stream: "coordinator" | "escrow";
  address: Address;
  deployBlock: bigint;
  decode(log: { topics: readonly Hex[]; data: Hex }): DecodedEvent | null;
}

export interface ScanContext {
  db: Db;
  client: PublicClient;
  spec: StreamSpec;
  log: Logger;
  range: number;
  abiVersion: string;
}

export interface ScanResult {
  scannedTo: bigint;
  inserted: number;
  reorg: boolean;
  head: bigint;
}

const KEEP_BLOCKS = 600n;
const ZERO_HASH = `0x${"0".repeat(64)}`;

async function getCheckpoint(db: Db, chainId: number, stream: string) {
  const rows = await db
    .select()
    .from(checkpoints)
    .where(and(eq(checkpoints.chainId, BigInt(chainId)), eq(checkpoints.stream, stream)))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Scans one stream forward from its checkpoint. Safe to call repeatedly and after a crash: events are
 * keyed by (chain, block hash, tx, log index), the checkpoint advances in the same transaction as the
 * events, and a changed block hash triggers a rewind to the common ancestor.
 */
export async function scanOnce(ctx: ScanContext): Promise<ScanResult> {
  const { db, client, spec, log } = ctx;
  const streamName = `${spec.stream}:${spec.address.toLowerCase()}`;
  const cp = await getCheckpoint(db, spec.chainId, streamName);
  const head = await client.getBlockNumber({ cacheTime: 0 });

  if (cp && cp.lastScannedBlock >= spec.deployBlock) {
    const onChain = await client.getBlock({ blockNumber: cp.lastScannedBlock }).catch(() => null);
    if (!onChain || onChain.hash.toLowerCase() !== cp.lastScannedHash.toLowerCase()) {
      await handleReorg(ctx, streamName, cp.lastScannedBlock);
      return { scannedTo: spec.deployBlock - 1n, inserted: 0, reorg: true, head };
    }
  }

  const from = cp ? cp.lastScannedBlock + 1n : spec.deployBlock;
  if (head < from) return { scannedTo: from - 1n, inserted: 0, reorg: false, head };

  let span = BigInt(ctx.range);
  let to = from + span - 1n > head ? head : from + span - 1n;
  let logs: Awaited<ReturnType<PublicClient["getLogs"]>> = [];
  for (;;) {
    try {
      logs = await client.getLogs({ address: spec.address, fromBlock: from, toBlock: to });
      break;
    } catch (err) {
      if (span <= 1n) throw err;
      // Adaptive range: providers reject large ranges or too many results.
      span = span / 2n;
      to = from + span - 1n;
      log.warn(
        { chainId: spec.chainId, span: span.toString() },
        "shrinking log range after RPC error",
      );
    }
  }

  const endBlock = await client.getBlock({ blockNumber: to });
  const blockInfo = new Map<bigint, { hash: Hex; parent: Hex; ts: Date }>();
  blockInfo.set(to, {
    hash: endBlock.hash,
    parent: endBlock.parentHash,
    ts: new Date(Number(endBlock.timestamp) * 1000),
  });
  for (const l of logs) {
    const bn = l.blockNumber!;
    if (!blockInfo.has(bn)) {
      const b = await client.getBlock({ blockNumber: bn });
      blockInfo.set(bn, {
        hash: b.hash,
        parent: b.parentHash,
        ts: new Date(Number(b.timestamp) * 1000),
      });
    }
  }

  const rows: (typeof chainEvents.$inferInsert)[] = [];
  const invoices = new Set<string>();
  const opInvoice = new Map<string, string>();
  const opIdOf = (d: DecodedEvent): string | null =>
    typeof d.args.opId === "string" ? (d.args.opId as string) : null;
  // First pass: learn op -> invoice links created within this batch.
  for (const l of logs) {
    const d = spec.decode({ topics: l.topics as Hex[], data: l.data });
    const op = d && opIdOf(d);
    if (d && op && d.invoiceId) opInvoice.set(op, d.invoiceId);
  }
  const resolveInvoice = async (op: string): Promise<string | null> => {
    const known = opInvoice.get(op);
    if (known) return known;
    const found = await db
      .select({ inv: chainEvents.invoiceOnchainId })
      .from(chainEvents)
      .where(and(eq(chainEvents.opId, op), sql`${chainEvents.invoiceOnchainId} is not null`))
      .limit(1);
    const inv = found[0]?.inv ?? null;
    if (inv) opInvoice.set(op, inv);
    return inv;
  };
  for (const l of logs) {
    const decoded = spec.decode({ topics: l.topics as Hex[], data: l.data });
    if (!decoded) continue; // not part of the ABI (never happens for our own contracts)
    const bi = blockInfo.get(l.blockNumber!)!;
    const op = opIdOf(decoded);
    const invoiceId = decoded.invoiceId ?? (op ? await resolveInvoice(op) : null);
    if (invoiceId) invoices.add(invoiceId);
    rows.push({
      chainId: BigInt(spec.chainId),
      blockHash: l.blockHash!.toLowerCase(),
      txHash: l.transactionHash!.toLowerCase(),
      logIndex: BigInt(l.logIndex!),
      contract: l.address.toLowerCase(),
      topic0: (l.topics[0] ?? ZERO_HASH).toLowerCase(),
      topics: l.topics as string[],
      data: l.data,
      blockNumber: l.blockNumber!,
      blockTimestamp: bi.ts,
      stream: spec.stream,
      kind: decoded.name,
      decoded: decoded.args,
      invoiceOnchainId: invoiceId,
      opId: op,
      canonical: true,
      abiVersion: ctx.abiVersion,
    });
  }

  await db.transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      if (chunk.length === 0) continue;
      await tx
        .insert(chainEvents)
        .values(chunk)
        .onConflictDoUpdate({
          target: [
            chainEvents.chainId,
            chainEvents.blockHash,
            chainEvents.txHash,
            chainEvents.logIndex,
          ],
          // A previously orphaned event that reappears on the canonical chain is canonical again.
          set: { canonical: true },
        });
    }
    for (const id of invoices) {
      await tx.insert(projectionDirty).values({ invoiceOnchainId: id }).onConflictDoNothing();
    }
    for (const [bn, bi] of blockInfo) {
      await tx
        .insert(scannedBlocks)
        .values({
          chainId: BigInt(spec.chainId),
          blockNumber: bn,
          blockHash: bi.hash.toLowerCase(),
          parentHash: bi.parent.toLowerCase(),
          blockTimestamp: bi.ts,
        })
        .onConflictDoUpdate({
          target: [scannedBlocks.chainId, scannedBlocks.blockNumber],
          set: {
            blockHash: bi.hash.toLowerCase(),
            parentHash: bi.parent.toLowerCase(),
            blockTimestamp: bi.ts,
          },
        });
    }
    await tx
      .insert(checkpoints)
      .values({
        chainId: BigInt(spec.chainId),
        stream: streamName,
        lastScannedBlock: to,
        lastScannedHash: endBlock.hash.toLowerCase(),
      })
      .onConflictDoUpdate({
        target: [checkpoints.chainId, checkpoints.stream],
        set: {
          lastScannedBlock: to,
          lastScannedHash: endBlock.hash.toLowerCase(),
          updatedAt: new Date(),
        },
      });
    if (to > KEEP_BLOCKS) {
      await tx
        .delete(scannedBlocks)
        .where(
          and(
            eq(scannedBlocks.chainId, BigInt(spec.chainId)),
            sql`${scannedBlocks.blockNumber} < ${to - KEEP_BLOCKS}`,
          ),
        );
    }
  });

  return { scannedTo: to, inserted: rows.length, reorg: false, head };
}

/**
 * Finds the highest stored block whose hash still matches the chain, marks every later event
 * non-canonical, rewinds the checkpoint and flags the affected invoices for projection. Nothing is
 * deleted: orphaned events stay as evidence and a conflict row records what happened.
 */
async function handleReorg(
  ctx: ScanContext,
  streamName: string,
  lastScanned: bigint,
): Promise<void> {
  const { db, client, spec, log } = ctx;
  const stored = await db
    .select()
    .from(scannedBlocks)
    .where(
      and(
        eq(scannedBlocks.chainId, BigInt(spec.chainId)),
        sql`${scannedBlocks.blockNumber} <= ${lastScanned}`,
      ),
    )
    .orderBy(sql`${scannedBlocks.blockNumber} desc`)
    .limit(512);

  let ancestor = spec.deployBlock - 1n;
  let ancestorHash: string = ZERO_HASH;
  for (const s of stored) {
    if (s.blockNumber < spec.deployBlock) break;
    const b = await client.getBlock({ blockNumber: s.blockNumber }).catch(() => null);
    if (b && b.hash.toLowerCase() === s.blockHash.toLowerCase()) {
      ancestor = s.blockNumber;
      ancestorHash = s.blockHash;
      break;
    }
  }
  log.warn(
    { chainId: spec.chainId, from: lastScanned.toString(), ancestor: ancestor.toString() },
    "reorg detected, rewinding",
  );

  await db.transaction(async (tx) => {
    const affected = await tx
      .update(chainEvents)
      .set({ canonical: false })
      .where(
        and(
          eq(chainEvents.chainId, BigInt(spec.chainId)),
          eq(chainEvents.contract, spec.address.toLowerCase()),
          gt(chainEvents.blockNumber, ancestor),
          eq(chainEvents.canonical, true),
        ),
      )
      .returning({
        inv: chainEvents.invoiceOnchainId,
        tx: chainEvents.txHash,
        block: chainEvents.blockNumber,
      });
    const invs = new Set(affected.map((a) => a.inv).filter((x): x is string => !!x));
    for (const id of invs) {
      await tx.insert(projectionDirty).values({ invoiceOnchainId: id }).onConflictDoNothing();
      await tx.insert(projectionConflicts).values({
        invoiceOnchainId: id,
        type: "REORG",
        evidence: {
          chainId: spec.chainId,
          rewoundFromBlock: lastScanned.toString(),
          commonAncestor: ancestor.toString(),
          orphanedEvents: affected
            .filter((a) => a.inv === id)
            .map((a) => ({ tx: a.tx, block: a.block.toString() })),
        },
      });
    }
    await tx
      .delete(scannedBlocks)
      .where(
        and(
          eq(scannedBlocks.chainId, BigInt(spec.chainId)),
          gt(scannedBlocks.blockNumber, ancestor),
        ),
      );
    await tx
      .insert(checkpoints)
      .values({
        chainId: BigInt(spec.chainId),
        stream: streamName,
        lastScannedBlock: ancestor,
        lastScannedHash: ancestorHash,
      })
      .onConflictDoUpdate({
        target: [checkpoints.chainId, checkpoints.stream],
        set: { lastScannedBlock: ancestor, lastScannedHash: ancestorHash, updatedAt: new Date() },
      });
  });
}

/** Marks events at or below the observed safe and finalized blocks. Heights only move forward. */
export async function updateFinality(
  db: Db,
  chainId: number,
  heads: { safe: bigint | null; finalized: bigint | null },
): Promise<void> {
  if (heads.finalized !== null) {
    await db
      .update(chainEvents)
      .set({ finality: "finalized" })
      .where(
        and(
          eq(chainEvents.chainId, BigInt(chainId)),
          eq(chainEvents.canonical, true),
          sql`${chainEvents.blockNumber} <= ${heads.finalized}`,
          sql`${chainEvents.finality} <> 'finalized'`,
        ),
      );
  }
  if (heads.safe !== null) {
    await db
      .update(chainEvents)
      .set({ finality: "safe" })
      .where(
        and(
          eq(chainEvents.chainId, BigInt(chainId)),
          eq(chainEvents.canonical, true),
          sql`${chainEvents.blockNumber} <= ${heads.safe}`,
          eq(chainEvents.finality, "included"),
        ),
      );
  }
  await db
    .update(checkpoints)
    .set({
      ...(heads.safe !== null ? { lastSafeBlock: heads.safe } : {}),
      ...(heads.finalized !== null ? { lastFinalizedBlock: heads.finalized } : {}),
      updatedAt: new Date(),
    })
    .where(eq(checkpoints.chainId, BigInt(chainId)));
}
