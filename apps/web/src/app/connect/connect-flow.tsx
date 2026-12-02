"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAccount, useChainId, useSignMessage } from "wagmi";
import { FAUCETS, LASNA_ID, PAYMENT_CHAINS, chainLabel } from "@tallyback/shared";
import { Banner, Button, Card, LinkButton, LoadingBlock, TestnetChip } from "../../components/ui";
import { ConnectOptions, SwitchNetwork, useIsSupportedChain } from "../../components/wallet";
import { ApiError } from "../../lib/api";
import { useSession } from "../../lib/session";

export function ConnectFlow() {
  const router = useRouter();
  const { me, loading, signIn, signOut } = useSession();
  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const { supported } = useIsSupportedChain();
  const { signMessageAsync } = useSignMessage();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [requestId, setRequestId] = useState<string | undefined>();

  async function doSignIn() {
    if (!address) return;
    setBusy(true);
    setProblem(null);
    setRequestId(undefined);
    try {
      await signIn({ address, chainId, signMessage: (message) => signMessageAsync({ message }) });
      router.push("/app");
    } catch (e) {
      if (e instanceof ApiError) {
        setProblem(
          e.status === 429 ? "Too many attempts. Wait a minute and try again." : e.body.message,
        );
        setRequestId(e.requestId);
      } else if (e instanceof Error && /reject|denied|declin|user/i.test(e.message)) {
        setProblem("You declined the wallet request. No new transaction was submitted.");
      } else {
        setProblem("Sign-in did not complete. Try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  const signedIn = !!me;
  const sameWallet = signedIn && address && me.user.wallet === address.toLowerCase();

  return (
    <div className="mx-auto max-w-3xl px-4 py-12 sm:px-6 sm:py-16">
      <p className="mb-3">
        <TestnetChip />
      </p>
      <h1 className="text-3xl font-semibold sm:text-4xl">Connect your wallet</h1>
      <p className="mt-3 max-w-2xl text-lg text-ink-2">
        Your wallet is your account. Signing in proves you own it and does not move funds. Tallyback
        never asks for a private key or seed phrase.
      </p>

      <ol className="mt-8 space-y-5">
        <li>
          <Card>
            <h2 className="text-lg font-semibold">1. Connect a wallet</h2>
            {isConnected && address ? (
              <p className="mt-2 text-ink-2">
                Connected as <span className="mono break-hash">{address}</span>
              </p>
            ) : (
              <>
                <p className="mt-1 text-ink-2">Connect a wallet to continue.</p>
                <div className="mt-4">
                  <ConnectOptions />
                </div>
              </>
            )}
          </Card>
        </li>
        <li>
          <Card>
            <h2 className="text-lg font-semibold">2. Get testnet funds</h2>
            <p className="mt-1 text-ink-2">
              Everything here runs on test networks. The tokens have no monetary value.
            </p>
            <ul className="mt-4 space-y-3 text-[15px]">
              <li>
                <strong>Test USDC</strong> for paying invoices:{" "}
                <a
                  className="font-medium text-green underline underline-offset-4"
                  href={FAUCETS.circleUsdc}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Circle testnet faucet<span className="sr-only"> (opens in a new tab)</span>
                </a>
                . Choose Base Sepolia or Unichain Sepolia.
              </li>
              <li>
                <strong>Network fees</strong>: you need the native test token on each network you
                use (ETH on Base Sepolia and Unichain Sepolia). Use that network&apos;s official
                faucet.
              </li>
              <li>
                <strong>Registering an invoice</strong> is a transaction on Reactive Lasna and costs
                lREACT. See how to get it in the{" "}
                <a
                  className="font-medium text-green underline underline-offset-4"
                  href={FAUCETS.lasnaDocs}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Reactive documentation<span className="sr-only"> (opens in a new tab)</span>
                </a>
                .
              </li>
            </ul>
          </Card>
        </li>
        <li>
          <Card>
            <h2 className="text-lg font-semibold">3. Sign in</h2>
            {loading ? (
              <div className="mt-3">
                <LoadingBlock label="Checking your session" />
              </div>
            ) : signedIn && sameWallet ? (
              <div className="mt-3 space-y-3">
                <Banner tone="green" title="You are signed in.">
                  Your session is active on this device.
                </Banner>
                <div className="flex flex-wrap gap-2">
                  <LinkButton href="/app">Open merchant workspace</LinkButton>
                  <Button variant="secondary" onClick={() => void signOut()}>
                    Sign out
                  </Button>
                </div>
              </div>
            ) : !isConnected ? (
              <p className="mt-1 text-ink-2">Connect a wallet first.</p>
            ) : !supported ? (
              <div className="mt-3 space-y-3">
                <Banner tone="amber" title="Unsupported network">
                  This wallet is on a network Tallyback does not support. Switch to{" "}
                  {PAYMENT_CHAINS.map((c) => c.name).join(", ")} or {chainLabel(LASNA_ID)}.
                </Banner>
                <SwitchNetwork chainId={LASNA_ID} />
              </div>
            ) : (
              <div className="mt-3 space-y-3">
                {signedIn && !sameWallet ? (
                  <Banner tone="amber" title="A different wallet is signed in">
                    Sign in with this wallet to switch accounts.
                  </Banner>
                ) : null}
                <p className="text-ink-2">
                  You will be asked to sign a message. It is free and has no cost or effect on
                  chain.
                </p>
                <Button loading={busy} onClick={() => void doSignIn()}>
                  Sign in with wallet
                </Button>
              </div>
            )}
            {problem ? (
              <div className="mt-3">
                <Banner tone="red" live="assertive" title={problem}>
                  {requestId ? (
                    <p className="text-sm">
                      Request ID <span className="mono">{requestId}</span>
                    </p>
                  ) : null}
                </Banner>
              </div>
            ) : null}
          </Card>
        </li>
      </ol>
    </div>
  );
}
