"use client";

import { useConfig, useConnect, useSendTransaction, useSwitchChain } from "wagmi";
import { getAccount, getChainId, waitForTransactionReceipt } from "wagmi/actions";
import type { Hex } from "viem";
import { chainLabel, LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";

export interface PreparedTx {
  chainId: number;
  to: string;
  data: string;
  value?: string;
}

type Id = 5318007 | 84532 | 1301;

/** Sends a transaction the API prepared, switching network first, and waits for its receipt. */
export function useWalletTx() {
  const { sendTransactionAsync } = useSendTransaction();
  const { switchChainAsync } = useSwitchChain();
  const { connectAsync } = useConnect();
  const config = useConfig();
  return async (
    tx: PreparedTx,
    onSent?: (hash: Hex) => void,
  ): Promise<{
    hash: Hex;
    status: "success" | "reverted";
    logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[];
  }> => {
    const chainId = tx.chainId as Id;
    // The app can look connected from a saved session while the wallet no longer lets this site use the
    // account (MetaMask answers 4100). Ask the wallet for its accounts; if it returns none, request access
    // again, which opens the wallet's connect prompt, instead of failing later with a misleading message.
    const { connector } = getAccount(config);
    if (connector) {
      const accounts = await connector.getAccounts().catch(() => []);
      if (!accounts.length) await connectAsync({ connector });
    }
    // Only switch when the wallet is on another network; a wallet already on the right one needs no switch.
    if (getChainId(config) !== chainId) await switchChainAsync({ chainId });
    const hash = await sendTransactionAsync({
      chainId,
      to: tx.to as Hex,
      data: tx.data as Hex,
      value: BigInt(tx.value ?? "0"),
    });
    onSent?.(hash);
    const r = await waitForTransactionReceipt(config, { chainId, hash, timeout: 180_000 });
    return { hash, status: r.status, logs: r.logs as never };
  };
}

/** Maps wallet and RPC failures to what the user can safely do next, using the product copy. */
export function describeWalletError(
  e: unknown,
  chainId?: number,
): { message: string; rejected: boolean; unknown: boolean } {
  // wagmi wraps provider errors; read the whole cause chain so a 4100 is not hidden behind "switch chain".
  const parts: string[] = [];
  for (let c: unknown = e, i = 0; c && i < 5; i++) {
    const x = c as { name?: string; message?: string; code?: number; cause?: unknown };
    parts.push(`${x.name ?? ""} ${x.message ?? String(c)} ${x.code ?? ""}`);
    c = x.cause;
  }
  const msg = parts.join(" | ");
  if (
    /user rejected|user denied|rejected the request|denied transaction|declin|ACTION_REJECTED|4001/i.test(
      msg,
    )
  ) {
    return {
      message: "You declined the wallet request. No new transaction was submitted.",
      rejected: true,
      unknown: false,
    };
  }
  if (/4100|not been authorized|unauthorized/i.test(msg)) {
    return {
      message:
        "Your wallet has not approved this site for the account. Open the wallet, connect this site to the account, then try again.",
      rejected: false,
      unknown: false,
    };
  }
  if (/insufficient funds|exceeds the balance|gas required exceeds/i.test(msg)) {
    const sym =
      chainId === LASNA_ID
        ? "lREACT"
        : (PAYMENT_CHAINS.find((c) => c.id === chainId)?.nativeSymbol ?? "the native token");
    return {
      message: `You need ${sym} for network fees${chainId ? ` on ${chainLabel(chainId)}` : ""}.`,
      rejected: false,
      unknown: false,
    };
  }
  if (/replaced|timeout|timed out|not found|could not be found/i.test(msg)) {
    return {
      message:
        "We cannot confirm this transaction yet. Check your wallet or explorer before trying again.",
      rejected: false,
      unknown: true,
    };
  }
  if (/chain|network|switch/i.test(msg)) {
    return {
      message:
        "The wallet could not switch networks. Add the network in your wallet and try again.",
      rejected: false,
      unknown: false,
    };
  }
  return {
    message:
      "The wallet request failed. No new transaction was confirmed. Check your wallet before trying again.",
    rejected: false,
    unknown: true,
  };
}
