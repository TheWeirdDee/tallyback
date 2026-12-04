import type { Address, Hex, PublicClient } from "viem";
import {
  computeInvoiceId,
  computeTermsHash,
  registryOf,
  reduceInvoice,
  LASNA_ID,
  type ChainEvent,
  type DeploymentManifest,
} from "@tallyback/shared";
import { decodeCoordinatorLog, decodeEscrowLog } from "@tallyback/shared/events";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";
import { getLogsChunked } from "./live";

/** Read-only reconstruction from deployed contracts and canonical logs. No database or signing key. */
export async function reconstructInvoice(
  manifest: DeploymentManifest,
  clients: Record<number, PublicClient>,
  invoiceId: Hex,
) {
  const coordinator = manifest.lasna.coordinator.address as Address;
  const view = await clients[LASNA_ID]!.readContract({
    address: coordinator,
    abi: invoiceCoordinatorAbi,
    functionName: "getInvoice",
    args: [invoiceId],
  });
  if (view.phase === 0) throw new Error("Invoice is not registered on this coordinator.");
  if (
    computeInvoiceId({
      coordinator,
      merchant: view.terms.merchant,
      salt: view.terms.salt,
    }).toLowerCase() !== invoiceId.toLowerCase() ||
    computeTermsHash(invoiceId, view.terms, registryOf(manifest)).toLowerCase() !==
      view.termsHash.toLowerCase()
  )
    throw new Error("Invoice terms do not match the deployment.");
  const streams = [
    {
      chainId: LASNA_ID,
      address: coordinator,
      block: manifest.lasna.coordinator.deployBlock,
      stream: "coordinator" as const,
    },
    {
      chainId: manifest.base.chainId,
      address: manifest.base.escrow.address as Address,
      block: manifest.base.escrow.deployBlock,
      stream: "escrow" as const,
    },
    {
      chainId: manifest.unichain.chainId,
      address: manifest.unichain.escrow.address as Address,
      block: manifest.unichain.escrow.deployBlock,
      stream: "escrow" as const,
    },
  ];
  const captured = await Promise.all(
    streams.map(async (s) => ({
      spec: s,
      logs: (await getLogsChunked(clients[s.chainId]!, s.address, BigInt(s.block))).map((log) => ({
        log,
        decoded: s.stream === "coordinator" ? decodeCoordinatorLog(log) : decodeEscrowLog(log),
      })),
    })),
  );
  const belongs = (id: unknown) =>
    typeof id === "string" && id.toLowerCase() === invoiceId.toLowerCase();
  const opIds = new Set(
    captured[0]!.logs
      .filter((l) => l.decoded && belongs(l.decoded.invoiceId))
      .flatMap(({ decoded }) => [
        decoded!.args.opId,
        decoded!.args.releaseOpId,
        decoded!.args.refundOpId,
      ])
      .filter((id): id is string => typeof id === "string"),
  );
  const events: ChainEvent[] = [];
  for (const { spec, logs } of captured) {
    const blocks = new Map<string, Date>();
    for (const { log, decoded } of logs) {
      if (
        !decoded ||
        !(
          belongs(decoded.invoiceId) ||
          (typeof decoded.args.opId === "string" && opIds.has(decoded.args.opId))
        )
      )
        continue;
      if (
        !log.blockHash ||
        log.blockNumber === null ||
        !log.transactionHash ||
        log.logIndex === null
      )
        throw new Error("RPC returned an incomplete log.");
      let at = blocks.get(log.blockHash);
      if (!at) {
        const block = await clients[spec.chainId]!.getBlock({ blockNumber: log.blockNumber });
        if (block.hash !== log.blockHash)
          throw new Error("Chain reorganized during reconstruction. Retry the read.");
        at = new Date(Number(block.timestamp) * 1000);
        blocks.set(log.blockHash, at);
      }
      events.push({
        chainId: spec.chainId,
        contract: spec.address,
        stream: spec.stream,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        txHash: log.transactionHash,
        logIndex: log.logIndex,
        blockTimestamp: at,
        name: decoded.name,
        args: decoded.args,
        finality: "included",
      });
    }
  }
  const projection = reduceInvoice(invoiceId.toLowerCase() as Hex, events);
  if (!projection.registered)
    throw new Error(
      "Registration history is incomplete. Use an RPC with deployment-block history.",
    );
  return {
    schemaVersion: 1,
    deploymentId: manifest.deploymentId,
    sampledAt: new Date().toISOString(),
    finality: "included",
    notice:
      "Independent RPC read. Included logs may reorganize; rerun before relying on a pending outcome. Private invoice metadata is not stored on chain.",
    coordinatorView: view,
    projection,
    events,
  };
}
