import { createPublicClient, http, parseAbi, type Address, type PublicClient } from "viem";
import { BASE_SEPOLIA_ID, LASNA_ID, PAYMENT_CHAINS, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";

export const RPC = {
  [BASE_SEPOLIA_ID]: "http://127.0.0.1:8545",
  [UNICHAIN_SEPOLIA_ID]: "http://127.0.0.1:8546",
  [LASNA_ID]: "http://127.0.0.1:8547",
} as Record<number, string>;
export const API = "http://127.0.0.1:4000";

const clients = new Map<number, PublicClient>();
export function client(chainId: number): PublicClient {
  let c = clients.get(chainId);
  if (!c) {
    c = createPublicClient({ transport: http(RPC[chainId]), cacheTime: 0 });
    clients.set(chainId, c);
  }
  return c;
}

export async function usdcBalance(chainId: number, who: Address): Promise<bigint> {
  const token = PAYMENT_CHAINS.find((c) => c.id === chainId)!.usdc;
  return (await client(chainId).readContract({
    address: token,
    abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
    functionName: "balanceOf",
    args: [who],
  })) as bigint;
}
