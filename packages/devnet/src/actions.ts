import { type Address, type Hex, encodePacked, keccak256, toHex } from "viem";
import { type HDAccount } from "viem/accounts";
import { PAYMENT_CHAINS, computeInvoiceId, paymentChainById, type Terms } from "@tallyback/shared";
import { artifacts } from "./artifacts";
import type { Devnet } from "./devnet";

export function randomSalt(): Hex {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return toHex(bytes);
}

export function escrowAddress(dn: Devnet, chainId: number): Address {
  return (chainId === PAYMENT_CHAINS[0].id ? dn.manifest.base : dn.manifest.unichain).escrow
    .address as Address;
}

export async function registerInvoice(
  dn: Devnet,
  terms: Terms,
  account: HDAccount = dn.accounts.merchant,
): Promise<{ invoiceId: Hex; txHash: Hex }> {
  const art = artifacts.coordinator();
  const hash = await dn.lasna.wallet.writeContract({
    account,
    chain: dn.lasna.wallet.chain,
    address: dn.manifest.lasna.coordinator.address as Address,
    abi: art.abi,
    functionName: "registerInvoice",
    args: [terms],
  });
  const r = await dn.lasna.pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("registerInvoice reverted");
  return {
    invoiceId: computeInvoiceId({
      coordinator: dn.manifest.lasna.coordinator.address as Address,
      merchant: terms.merchant,
      salt: terms.salt,
    }),
    txHash: hash,
  };
}

export async function getInvoice(dn: Devnet, invoiceId: Hex) {
  return dn.lasna.pub.readContract({
    address: dn.manifest.lasna.coordinator.address as Address,
    abi: artifacts.coordinator().abi,
    functionName: "getInvoice",
    args: [invoiceId],
  }) as Promise<{
    termsHash: Hex;
    phase: number;
    version: bigint;
    winnerDepositId: Hex;
    acceptedChainId: bigint;
    prepareAckMask: number;
    openAckMask: number;
    terms: { amount: bigint; expiresAt: bigint; chainMask: number };
  }>;
}

export async function usdcBalance(dn: Devnet, chainId: number, who: Address): Promise<bigint> {
  const def = paymentChainById(chainId)!;
  return dn.chainOf(chainId).pub.readContract({
    address: def.usdc,
    abi: artifacts.usdc().abi,
    functionName: "balanceOf",
    args: [who],
  }) as Promise<bigint>;
}

/** Approves the exact amount (never unlimited) and deposits. Returns the deposit tx hash. */
export async function approveAndDeposit(
  dn: Devnet,
  chainId: number,
  payer: HDAccount,
  invoiceId: Hex,
  termsHash: Hex,
  amountRaw: bigint,
): Promise<{ approveTx: Hex; depositTx: Hex }> {
  const c = dn.chainOf(chainId);
  const def = paymentChainById(chainId)!;
  const escrow = escrowAddress(dn, chainId);
  const approveTx = await c.wallet.writeContract({
    account: payer,
    chain: c.wallet.chain,
    address: def.usdc,
    abi: artifacts.usdc().abi,
    functionName: "approve",
    args: [escrow, amountRaw],
  });
  await c.pub.waitForTransactionReceipt({ hash: approveTx });
  const depositTx = await c.wallet.writeContract({
    account: payer,
    chain: c.wallet.chain,
    address: escrow,
    abi: artifacts.escrow().abi,
    functionName: "deposit",
    args: [invoiceId, amountRaw, termsHash],
    gas: 1_000_000n,
  });
  const r = await c.pub.waitForTransactionReceipt({ hash: depositTx });
  if (r.status !== "success") throw new Error("deposit reverted");
  return { approveTx, depositTx };
}

export function buildTerms(
  dn: Devnet,
  args: {
    amountRaw: bigint;
    durationSeconds?: number;
    chainMask?: number;
    recipients?: { base: Address; unichain: Address };
  },
): Terms {
  const mask = args.chainMask ?? 3;
  const rec = args.recipients ?? {
    base: dn.accounts.merchant.address,
    unichain: dn.accounts.merchant.address,
  };
  return {
    merchant: dn.accounts.merchant.address,
    salt: randomSalt(),
    amount: args.amountRaw,
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + (args.durationSeconds ?? 3600)),
    chainMask: mask,
    baseRecipient: mask & 1 ? rec.base : "0x0000000000000000000000000000000000000000",
    unichainRecipient: mask & 2 ? rec.unichain : "0x0000000000000000000000000000000000000000",
    metadataHash: keccak256(encodePacked(["string"], ["dev"])),
  };
}
