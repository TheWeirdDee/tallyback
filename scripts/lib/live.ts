import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type AbiEvent,
  type Account,
  type Address,
  type Log,
  type PublicClient,
  type WalletClient,
} from "viem";
import { LASNA, LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";

export interface LiveChain {
  chainId: number;
  name: string;
  nativeSymbol: string;
  rpc: string;
  pub: PublicClient;
  wallet: (account: Account) => WalletClient;
}

export function liveChain(chainId: number, rpc: string): LiveChain {
  const def = PAYMENT_CHAINS.find((c) => c.id === chainId);
  const name = chainId === LASNA_ID ? LASNA.name : def!.name;
  const nativeSymbol = chainId === LASNA_ID ? LASNA.nativeSymbol : def!.nativeSymbol;
  const chain = defineChain({
    id: chainId,
    name,
    nativeCurrency: { name: nativeSymbol, symbol: nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const transport = http(rpc, { retryCount: 4, retryDelay: 600, timeout: 30_000 });
  return {
    chainId,
    name,
    nativeSymbol,
    rpc,
    pub: createPublicClient({ chain, transport, cacheTime: 0, pollingInterval: 1000 }),
    wallet: (account) => createWalletClient({ account, chain, transport }),
  };
}

export function liveChains(env: {
  BASE_RPC_URL: string;
  UNICHAIN_RPC_URL: string;
  LASNA_RPC_URL: string;
}) {
  return {
    base: liveChain(PAYMENT_CHAINS[0].id, env.BASE_RPC_URL),
    unichain: liveChain(PAYMENT_CHAINS[1].id, env.UNICHAIN_RPC_URL),
    lasna: liveChain(LASNA_ID, env.LASNA_RPC_URL),
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `eth_getLogs` over [fromBlock, latest] in bounded windows. Public RPCs cap the block range (Base
 * Sepolia allows 200 blocks per query), so an open-ended query fails on any run longer than a few
 * minutes. The window comes from INDEXER_LOG_RANGE (default 200 blocks) and is halved whenever the
 * endpoint still rejects it.
 */
export async function getLogsChunked(
  pub: PublicClient,
  address: Address,
  fromBlock: bigint,
  range = BigInt(Number(process.env.INDEXER_LOG_RANGE) || 200),
  filter: { event?: AbiEvent; args?: Record<string, unknown> } = {},
) {
  const latest = await pub.getBlockNumber();
  const out: Log[] = [];
  let step = range > 0n ? range : 200n;
  let from = fromBlock;
  while (from <= latest) {
    const to = from + step - 1n > latest ? latest : from + step - 1n;
    try {
      out.push(
        ...((await pub.getLogs({
          address,
          fromBlock: from,
          toBlock: to,
          ...(filter.event ? { event: filter.event, args: filter.args } : {}),
        } as never)) as Log[]),
      );
      from = to + 1n;
    } catch (e) {
      if (step <= 1n) throw e;
      step = step / 2n;
    }
  }
  return out;
}
