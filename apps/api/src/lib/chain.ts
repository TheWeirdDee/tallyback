import {
  createPublicClient,
  defineChain,
  encodeFunctionData,
  http,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  LASNA_ID,
  PAYMENT_CHAINS,
  registryOf,
  type DeploymentManifest,
  type PaymentChain,
} from "@tallyback/shared";
import { erc20Abi, invoiceCoordinatorAbi, invoiceEscrowAbi } from "@tallyback/shared/abi";
import type { AppContext } from "../context";

export function makeClients(env: {
  BASE_RPC_URL: string;
  UNICHAIN_RPC_URL: string;
  LASNA_RPC_URL: string;
}) {
  const mk = (id: number, name: string, symbol: string, url: string): PublicClient => {
    const chain = defineChain({
      id,
      name,
      nativeCurrency: { name: symbol, symbol, decimals: 18 },
      rpcUrls: { default: { http: [url] } },
    });
    return createPublicClient({
      chain,
      cacheTime: 0,
      transport: http(url, { retryCount: 2, retryDelay: 300, timeout: 15_000 }),
    });
  };
  return {
    base: mk(PAYMENT_CHAINS[0].id, PAYMENT_CHAINS[0].name, "ETH", env.BASE_RPC_URL),
    unichain: mk(PAYMENT_CHAINS[1].id, PAYMENT_CHAINS[1].name, "ETH", env.UNICHAIN_RPC_URL),
    lasna: mk(LASNA_ID, "Reactive Lasna", "lREACT", env.LASNA_RPC_URL),
  };
}

export function clientFor(app: AppContext, chainId: number): PublicClient {
  if (chainId === LASNA_ID) return app.clients.lasna;
  if (chainId === PAYMENT_CHAINS[0].id) return app.clients.base;
  if (chainId === PAYMENT_CHAINS[1].id) return app.clients.unichain;
  throw new Error(`unsupported chain ${chainId}`);
}

export function manifestChain(m: DeploymentManifest, chainId: number) {
  return chainId === PAYMENT_CHAINS[0].id
    ? m.base
    : chainId === PAYMENT_CHAINS[1].id
      ? m.unichain
      : null;
}

export function coordinatorAddress(m: DeploymentManifest): Address {
  return m.lasna.coordinator.address as Address;
}

export function registrationCalldata(terms: {
  merchant: Address;
  salt: Hex;
  amount: bigint;
  expiresAt: bigint;
  chainMask: number;
  baseRecipient: Address;
  unichainRecipient: Address;
  metadataHash: Hex;
}): Hex {
  return encodeFunctionData({
    abi: invoiceCoordinatorAbi,
    functionName: "registerInvoice",
    args: [terms],
  });
}

export function cancelCalldata(invoiceId: Hex): Hex {
  return encodeFunctionData({
    abi: invoiceCoordinatorAbi,
    functionName: "cancelInvoice",
    args: [invoiceId],
  });
}

export function approveCalldata(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] });
}

export function depositCalldata(invoiceId: Hex, amount: bigint, termsHash: Hex): Hex {
  return encodeFunctionData({
    abi: invoiceEscrowAbi,
    functionName: "deposit",
    args: [invoiceId, amount, termsHash],
  });
}

export interface OnchainInvoice {
  termsHash: Hex;
  phase: number;
  version: number;
  openAckMask: number;
  prepareAckMask: number;
  winnerDepositId: Hex;
  terms: {
    merchant: Address;
    salt: Hex;
    amount: bigint;
    expiresAt: bigint;
    chainMask: number;
    baseRecipient: Address;
    unichainRecipient: Address;
    metadataHash: Hex;
  };
}

/** Reads the coordinator's own view of an invoice. This, not the database, decides payability. */
export async function readOnchainInvoice(app: AppContext, invoiceId: Hex): Promise<OnchainInvoice> {
  const v = (await app.clients.lasna.readContract({
    address: coordinatorAddress(app.manifest),
    abi: invoiceCoordinatorAbi,
    functionName: "getInvoice",
    args: [invoiceId],
  })) as unknown as OnchainInvoice & { version: bigint };
  return { ...v, version: Number(v.version) };
}

export async function readLocalPhase(
  app: AppContext,
  chain: PaymentChain,
  invoiceId: Hex,
): Promise<{ phase: number; termsHash: Hex; recipient: Address; due: bigint; expiresAt: bigint }> {
  const mc = manifestChain(app.manifest, chain.id)!;
  const v = (await clientFor(app, chain.id).readContract({
    address: mc.escrow.address as Address,
    abi: invoiceEscrowAbi,
    functionName: "getLocalInvoice",
    args: [invoiceId],
  })) as unknown as {
    phase: number;
    termsHash: Hex;
    recipient: Address;
    due: bigint;
    expiresAt: bigint;
  };
  return v;
}

export function registryForHash(m: DeploymentManifest) {
  return registryOf(m);
}
