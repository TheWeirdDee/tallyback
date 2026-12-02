"use client";

import { useAccount, useChainId, useConnect, useDisconnect, useSwitchChain } from "wagmi";
import { chainLabel, LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";
import { Banner, Button } from "./ui";
import { hasWalletConnect } from "../lib/wagmi";

/** Friendly connector names; the injected connector is whatever browser wallet is installed. */
export function ConnectOptions({ onConnected }: { onConnected?: () => void }) {
  const { connectors, connect, isPending, error, reset } = useConnect({
    mutation: { onSuccess: () => onConnected?.() },
  });
  const injected = connectors.filter((c) => c.type === "injected");
  const wc = connectors.find((c) => c.id === "walletConnect");
  const noWallet =
    typeof window !== "undefined" &&
    injected.length === 1 &&
    injected[0]!.name === "Injected" &&
    !(window as unknown as { ethereum?: unknown }).ethereum;
  return (
    <div className="space-y-3">
      {noWallet && !hasWalletConnect ? (
        <Banner tone="amber" title="No browser wallet found">
          Install a wallet such as MetaMask or Rabby, then reload this page. Tallyback never asks
          for a private key or seed phrase.
        </Banner>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {injected.map((c) => (
          <Button
            key={c.uid}
            variant="secondary"
            loading={isPending}
            onClick={() => {
              reset();
              connect({ connector: c });
            }}
          >
            {c.name === "Injected" ? "Browser wallet" : c.name}
          </Button>
        ))}
        {wc ? (
          <Button
            variant="secondary"
            loading={isPending}
            onClick={() => {
              reset();
              connect({ connector: wc });
            }}
          >
            WalletConnect
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm font-medium text-red">
          {/rejected|denied|declin/i.test(error.message)
            ? "You declined the wallet request. No new transaction was submitted."
            : "The wallet could not connect. Check it is unlocked and try again."}
        </p>
      ) : null}
    </div>
  );
}

export function useIsSupportedChain(): { chainId: number | undefined; supported: boolean } {
  const { isConnected } = useAccount();
  const chainId = useChainId();
  return {
    chainId: isConnected ? chainId : undefined,
    supported: [LASNA_ID, ...PAYMENT_CHAINS.map((c) => c.id)].includes(chainId),
  };
}

/** Prompts to switch to the network an action needs. Uses the exact copy for the wrong-network state. */
export function SwitchNetwork({
  chainId,
  children,
}: {
  chainId: number;
  children?: React.ReactNode;
}) {
  const current = useChainId();
  const { isConnected } = useAccount();
  const { switchChain, isPending, error } = useSwitchChain();
  if (!isConnected || current === chainId) return <>{children}</>;
  return (
    <div className="space-y-2">
      <p className="text-[15px]">Switch to {chainLabel(chainId)} to continue.</p>
      <Button
        loading={isPending}
        onClick={() => switchChain({ chainId: chainId as 5318007 | 84532 | 1301 })}
      >
        Switch network
      </Button>
      {error ? (
        <p role="alert" className="text-sm font-medium text-red">
          The wallet could not switch networks. Add {chainLabel(chainId)} in your wallet and try
          again.
        </p>
      ) : null}
    </div>
  );
}

export function WalletPill({ compact = false }: { compact?: boolean }) {
  const { address, isConnected } = useAccount();
  const { disconnect } = useDisconnect();
  const chainId = useChainId();
  if (!isConnected || !address) return null;
  return (
    <div className="flex items-center gap-2 text-sm">
      <span className="hidden rounded-full border border-line bg-surface px-3 py-1 font-medium lg:inline">
        {chainLabel(chainId)}
      </span>
      <span className="mono rounded-full border border-line bg-surface px-3 py-1" title={address}>
        {address.slice(0, 6)}...{address.slice(-4)}
      </span>
      <span className={compact ? "hidden lg:inline-flex" : "inline-flex"}>
        <Button
          variant="ghost"
          className="min-h-9 px-2 py-1 text-[14px]"
          onClick={() => disconnect()}
        >
          Disconnect
        </Button>
      </span>
    </div>
  );
}
