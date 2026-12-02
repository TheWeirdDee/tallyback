import { createPublicClient, defineChain, http, type PublicClient } from "viem";
import { LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";

/** Public read clients. No signing key ever exists in this process. */
export function makeClient(chainId: number, url: string): PublicClient {
  const known =
    chainId === LASNA_ID
      ? { name: "Reactive Lasna", symbol: "lREACT" }
      : {
          name: PAYMENT_CHAINS.find((c) => c.id === chainId)?.name ?? `Chain ${chainId}`,
          symbol: "ETH",
        };
  const chain = defineChain({
    id: chainId,
    name: known.name,
    nativeCurrency: { name: known.symbol, symbol: known.symbol, decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  return createPublicClient({
    chain,
    // cacheTime 0: the indexer must always see the live head, never a cached block number.
    cacheTime: 0,
    transport: http(url, { retryCount: 4, retryDelay: 400, timeout: 20_000 }),
  });
}

export type ConfirmationPolicy = "included" | "safe" | "finalized" | number;

export function parsePolicy(v: string): ConfirmationPolicy {
  if (v === "included" || v === "safe" || v === "finalized") return v;
  return Number(v);
}

export interface ChainHeads {
  latest: bigint;
  safe: bigint | null;
  finalized: bigint | null;
}

/** True when an event in `block` satisfies the confirmation policy given the observed heads. */
export function isConfirmed(policy: ConfirmationPolicy, block: bigint, heads: ChainHeads): boolean {
  if (policy === "included") return block <= heads.latest;
  if (policy === "safe") return heads.safe !== null && block <= heads.safe;
  if (policy === "finalized") return heads.finalized !== null && block <= heads.finalized;
  return heads.latest >= block + BigInt(policy);
}
