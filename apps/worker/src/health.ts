import type { Address, PublicClient } from "viem";
import { healthSnapshots, type Db } from "@tallyback/database";
import { LASNA, LASNA_ID, PAYMENT_CHAINS, type DeploymentManifest } from "@tallyback/shared";
import { invoiceCoordinatorAbi, invoiceEscrowAbi, payableAbi } from "@tallyback/shared/abi";
import type { Logger } from "./log";

export interface ChainHealth {
  chainId: number;
  ok: boolean;
  headBlock: string | null;
  headTimestamp: number | null;
  headAgeSeconds: number | null;
  rpcLatencyMs: number | null;
  contract: Address;
  nativeBalanceWei: string | null;
  debtWei: string | null;
  reservesWei: string | null;
  /** Pricing inputs used to estimate how many callbacks the funds cover. */
  gasPriceWei: string | null;
  coeffPer1000: string | null;
  extraGas: string | null;
  error?: string;
  /** Coordinator only. */
  coordinator?: {
    activeInvoices: number;
    intakePaused: boolean;
    incidentFlagged: boolean;
    cronEnabled: boolean;
    lastCronAt: number;
    expiryQueue: string;
    retryQueue: string;
    subscriptions: "confirmed" | "missing" | "unknown";
    /** Keeper wallet that calls processDue while cron is off, and its lREACT balance. */
    keeperAddress?: Address;
    keeperBalanceWei?: string | null;
  };
  /** Escrow only. */
  escrow?: {
    totalLiabilityRaw: string;
    intakePaused: boolean;
    intakeEpoch: string;
    tokenBalanceRaw: string;
  };
}

async function timed<T>(fn: () => Promise<T>): Promise<{ v: T; ms: number }> {
  const t = Date.now();
  const v = await fn();
  return { v, ms: Date.now() - t };
}

export async function sampleChain(
  client: PublicClient,
  chainId: number,
  manifest: DeploymentManifest,
  keeperAddress?: Address,
): Promise<ChainHealth> {
  const isLasna = chainId === LASNA_ID;
  const def = PAYMENT_CHAINS.find((c) => c.id === chainId);
  const contract = (
    isLasna
      ? manifest.lasna.coordinator.address
      : chainId === PAYMENT_CHAINS[0].id
        ? manifest.base.escrow.address
        : manifest.unichain.escrow.address
  ) as Address;
  const servicePoint = (
    isLasna
      ? manifest.lasna.systemContract
      : chainId === PAYMENT_CHAINS[0].id
        ? manifest.base.callbackProxy
        : manifest.unichain.callbackProxy
  ) as Address;
  const out: ChainHealth = {
    chainId,
    ok: false,
    headBlock: null,
    headTimestamp: null,
    headAgeSeconds: null,
    rpcLatencyMs: null,
    contract,
    nativeBalanceWei: null,
    debtWei: null,
    reservesWei: null,
    gasPriceWei: null,
    coeffPer1000: null,
    extraGas: null,
  };
  try {
    const { v: block, ms } = await timed(() => client.getBlock({ blockTag: "latest" }));
    out.rpcLatencyMs = ms;
    out.headBlock = block.number.toString();
    out.headTimestamp = Number(block.timestamp);
    out.headAgeSeconds = Math.max(0, Math.floor(Date.now() / 1000) - Number(block.timestamp));
    out.nativeBalanceWei = (await client.getBalance({ address: contract })).toString();
    // Debt and reserves are read from the service provider (system contract or callback proxy).
    out.debtWei =
      (
        (await client
          .readContract({
            address: servicePoint,
            abi: payableAbi,
            functionName: "debt",
            args: [contract],
          })
          .catch(() => null)) ?? null
      )?.toString() ?? null;
    out.reservesWei =
      (
        (await client
          .readContract({
            address: servicePoint,
            abi: payableAbi,
            functionName: "reserves",
            args: [contract],
          })
          .catch(() => null)) ?? null
      )?.toString() ?? null;

    const price = async (fn: string) =>
      (
        (await client
          .readContract({
            address: servicePoint,
            abi: [
              {
                type: "function",
                name: fn,
                stateMutability: "view",
                inputs: [],
                outputs: [{ name: "", type: "uint256" }],
              },
            ] as const,
            functionName: fn,
          } as never)
          .catch(() => null)) as bigint | null
      )?.toString() ?? null;
    out.gasPriceWei = (await client.getGasPrice().catch(() => null))?.toString() ?? null;
    out.coeffPer1000 = await price("_gasPriceCoeffPer1000");
    out.extraGas = await price("_extraGas");

    if (isLasna) {
      const r = (fn: string) =>
        client.readContract({
          address: contract,
          abi: invoiceCoordinatorAbi,
          functionName: fn,
        } as never);
      const [active, paused, incident, cron, lastCron, queues] = await Promise.all([
        r("activeInvoices"),
        r("intakePaused"),
        r("incidentFlagged"),
        r("cronEnabled"),
        r("lastCronAt"),
        r("queueLengths"),
      ]);
      const q = queues as readonly [bigint, bigint];
      out.coordinator = {
        activeInvoices: Number(active),
        intakePaused: Boolean(paused),
        incidentFlagged: Boolean(incident),
        cronEnabled: Boolean(cron),
        lastCronAt: Number(lastCron),
        expiryQueue: q[0].toString(),
        retryQueue: q[1].toString(),
        subscriptions: await checkSubscriptions(client, manifest, Boolean(cron)),
        ...(keeperAddress
          ? {
              keeperAddress,
              keeperBalanceWei:
                (
                  await client.getBalance({ address: keeperAddress }).catch(() => null)
                )?.toString() ?? null,
            }
          : {}),
      };
    } else if (def) {
      const r = (fn: string) =>
        client.readContract({
          address: contract,
          abi: invoiceEscrowAbi,
          functionName: fn,
        } as never);
      const [liability, paused, epoch] = await Promise.all([
        r("totalLiability"),
        r("intakePaused"),
        r("intakeEpoch"),
      ]);
      const token = (
        chainId === PAYMENT_CHAINS[0].id
          ? manifest.base.token.address
          : manifest.unichain.token.address
      ) as Address;
      const bal = await client.readContract({
        address: token,
        abi: [
          {
            type: "function",
            name: "balanceOf",
            stateMutability: "view",
            inputs: [{ name: "a", type: "address" }],
            outputs: [{ name: "", type: "uint256" }],
          },
        ] as const,
        functionName: "balanceOf",
        args: [contract],
      });
      out.escrow = {
        totalLiabilityRaw: (liability as bigint).toString(),
        intakePaused: Boolean(paused),
        intakeEpoch: (epoch as bigint).toString(),
        tokenBalanceRaw: bal.toString(),
      };
    }
    out.ok = true;
  } catch (e) {
    out.error = e instanceof Error ? e.message.slice(0, 200) : "unknown error";
  }
  return out;
}

/**
 * Confirms event subscriptions and, when enabled, cron through the Reactive-specific RPC.
 * Returns `unknown` when the RPC is unavailable (for example on the local harness).
 */
export async function checkSubscriptions(
  client: PublicClient,
  manifest: DeploymentManifest,
  cronEnabled: boolean,
): Promise<"confirmed" | "missing" | "unknown"> {
  try {
    type Filter = {
      ChainId: number;
      Contract: string | null;
      Topics: (string | null)[];
      Configs: { Contract: string; Active: boolean }[];
    };
    const res = (await client.request({
      method: "rnk_getFilters" as never,
      params: [] as never,
    })) as unknown as { TopicFilters?: Filter[]; topicFilters?: Filter[] };
    // Lasna answers with "TopicFilters"; accept either casing so a rename does not read as "unknown".
    const filters = res.TopicFilters ?? res.topicFilters;
    if (!Array.isArray(filters)) return "unknown";
    const coordinator = manifest.lasna.coordinator.address.toLowerCase();
    const mine = filters.filter((f) =>
      f.Configs.some((c) => c.Contract.toLowerCase() === coordinator && c.Active),
    );
    const has = (chainId: number, contract: string, topic: string | null) =>
      mine.some(
        (f) =>
          f.ChainId === chainId &&
          (f.Contract ?? "").toLowerCase() === contract.toLowerCase() &&
          (f.Topics[0] ?? "").toLowerCase() === (topic ?? "").toLowerCase(),
      );
    const { DEPOSIT_RECEIVED_TOPIC, OPERATION_APPLIED_TOPIC } = await import("@tallyback/shared");
    const ok =
      has(manifest.base.chainId, manifest.base.escrow.address, DEPOSIT_RECEIVED_TOPIC) &&
      has(manifest.base.chainId, manifest.base.escrow.address, OPERATION_APPLIED_TOPIC) &&
      has(manifest.unichain.chainId, manifest.unichain.escrow.address, DEPOSIT_RECEIVED_TOPIC) &&
      has(manifest.unichain.chainId, manifest.unichain.escrow.address, OPERATION_APPLIED_TOPIC) &&
      (!cronEnabled || has(LASNA_ID, LASNA.cronEmitter, manifest.lasna.cron.topic0));
    return ok ? "confirmed" : "missing";
  } catch {
    return "unknown";
  }
}

export async function recordHealth(db: Db, h: ChainHealth, log: Logger): Promise<void> {
  await db.insert(healthSnapshots).values({ chainId: BigInt(h.chainId), ok: h.ok, data: h });
  if (!h.ok) log.warn({ chainId: h.chainId, error: h.error }, "health sample failed");
}
