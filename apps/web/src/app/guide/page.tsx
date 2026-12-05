import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { PublicShell } from "../../components/site";
import { Banner, LinkButton } from "../../components/ui";
import { serverGetStatus } from "../../lib/server";

export const metadata: Metadata = {
  title: "How to use Tallyback",
  description:
    "Step by step: check the on-chain proof in three clicks, or run a real two-network payment yourself on the testnets.",
  alternates: { canonical: "/guide" },
};
export const dynamic = "force-dynamic";

const FAUCET = "0x2afaFD298b23b62760711756088F75B7409f5967";
const ESCROW = "0x3855457ec6E422aEFfc0F807D967428FF9Be1065";

interface Health {
  overall: string;
  chains: {
    chainId: number;
    status: string;
    reasons: string[];
    estimatedOperations: number | null;
  }[];
}

/** Whether a fresh hosted payment can complete right now, from the same health data the app uses. */
async function Readiness() {
  const res = await serverGetStatus<Health>("/public/health", 0);
  if (!("data" in res)) {
    return (
      <Banner tone="amber" live="off" title="Live status could not be read right now.">
        Path 1 above still works: the proof pages are recorded transactions.
      </Banner>
    );
  }
  const lasna = res.data.chains.find((c) => c.chainId === 5318007);
  const ops = lasna?.estimatedOperations ?? null;
  const low = ops !== null && ops < 10;
  const funding = lasna?.reasons.find((r) => /funds cover|keeper wallet holds less|debt/i.test(r));
  if (low || funding) {
    return (
      <Banner
        tone="amber"
        live="off"
        title="Path 2 is paused while Reactive Lasna is topped up. Path 1 above is unaffected."
      >
        {funding ?? `The coordinator can pay for about ${ops} more operations.`} One invoice with a
        duplicate payment uses about 8. Check back shortly.{" "}
        <Link className="font-medium underline" href="/proof#health">
          Live status
        </Link>
      </Banner>
    );
  }
  return (
    <Banner tone="green" live="off" title="Ready: the deployment can take a fresh payment now.">
      Reactive Lasna has funds for about {ops ?? "several"} operations and every network reports
      healthy or close to it.
    </Banner>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-3">
      <span
        aria-hidden="true"
        className="mono flex h-8 w-8 items-center justify-center rounded-full border border-line-strong text-sm"
      >
        {n}
      </span>
      <div>
        <h3 className="font-semibold">{title}</h3>
        <div className="mt-1 space-y-2 text-[15px] text-ink-2">{children}</div>
      </div>
    </li>
  );
}

function See({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-line bg-sunken px-3 py-2 text-sm">
      <span className="font-medium text-green">You should see: </span>
      {children}
    </p>
  );
}

const H2 = ({ id, children }: { id: string; children: string }) => (
  <h2 id={id} className="scroll-mt-24 text-2xl font-semibold tracking-tight">
    {children}
  </h2>
);

export default function GuidePage() {
  return (
    <PublicShell>
      <div className="mx-auto w-full max-w-3xl space-y-12 px-4 py-10 sm:px-6 sm:py-14">
        <header className="space-y-4">
          <h1 className="text-4xl font-semibold tracking-tight">How to use Tallyback</h1>
          <p className="text-lg text-ink-2">
            Tallyback gives a merchant one USDC payment link that works on Base Sepolia and Unichain
            Sepolia. If the client pays twice, a Reactive contract on Reactive Lasna picks one
            payment for the merchant and sends the other back to the client, on the network it came
            from.
          </p>
          <p className="text-ink-2">There are two ways to see it work:</p>
          <ul className="list-disc space-y-1 pl-6 text-ink-2">
            <li>
              <a className="text-green underline" href="#check">
                Path 1: check the proof
              </a>{" "}
              (2 minutes, no wallet). Recorded transactions you can open in each explorer.
            </li>
            <li>
              <a className="text-green underline" href="#try">
                Path 2: make a real payment
              </a>{" "}
              (about 15 minutes, two wallets with test funds).
            </li>
          </ul>
        </header>

        <section aria-labelledby="check" className="space-y-5">
          <H2 id="check">Path 1: check the proof, no wallet needed</H2>
          <ol className="space-y-6">
            <Step n={1} title="Open the proof list">
              <p>
                Every row is a run recorded on the public testnets. Nothing here needs a wallet.
              </p>
              <p>
                <LinkButton href="/proof?scenario=competing-deposits#runs">
                  Open the recorded races
                </LinkButton>
              </p>
            </Step>
            <Step n={2} title="Open a race: “Two deposits on two networks, one winner”">
              <p>The run page starts with the result, then the transactions that decided it.</p>
              <See>
                a line like “3.00 USDC released on Unichain Sepolia · 3.00 USDC refunded on Base
                Sepolia”, and under each deposit three links: Origin deposit, Lasna decision, and
                the Release or Refund callback.
              </See>
            </Step>
            <Step n={3} title="Click the three links for the winning deposit">
              <p>
                <strong>Origin deposit</strong> opens the payer’s deposit on Base or Unichain.{" "}
                <strong>Lasna decision</strong> opens the Reactive transaction that chose it (event
                DepositDecided). <strong>Release callback</strong> opens the escrow transaction that
                paid the merchant (event OperationApplied, with a USDC transfer to the merchant).
              </p>
              <See>
                the same deposit id in the deposit and the decision, and the decision’s release
                operation id in the callback. Repeat for the other deposit to see the refund.
              </See>
            </Step>
            <Step n={4} title="Optional: re-check every receipt yourself">
              <p>
                Clone the repository and run <span className="mono">pnpm evidence:verify</span>. It
                re-reads each recorded receipt and event from the chains and checks that every
                operation was applied once.
              </p>
            </Step>
          </ol>
        </section>

        <section aria-labelledby="try" className="space-y-6">
          <H2 id="try">Path 2: make a real payment yourself</H2>
          <Readiness />
          <p className="text-ink-2">
            You play two people: the <strong>merchant</strong> who sends the invoice and the{" "}
            <strong>client</strong> who pays it. Use two browser profiles, each with MetaMask or
            Rabby, so each person has their own wallet. Everything is testnet money.
          </p>

          <div className="space-y-3">
            <h3 className="text-lg font-semibold">What each wallet needs</h3>
            <div
              className="overflow-x-auto rounded-[10px] border border-line"
              tabIndex={0}
              role="region"
              aria-label="Wallet funding requirements (scrolls sideways on small screens)"
            >
              <table className="w-full min-w-[34rem] text-left text-[15px]">
                <thead className="bg-sunken text-sm text-ink-3">
                  <tr>
                    <th className="px-4 py-2 font-medium">Who</th>
                    <th className="px-4 py-2 font-medium">Needs</th>
                    <th className="px-4 py-2 font-medium">Why</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  <tr>
                    <td className="px-4 py-3 font-medium">Merchant</td>
                    <td className="px-4 py-3">About 0.2 lREACT on Reactive Lasna</td>
                    <td className="px-4 py-3 text-ink-2">
                      Creating an invoice is one transaction on Lasna (it costs about 0.07; the
                      network wants 0.13 available to send it).
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-3 font-medium">Client</td>
                    <td className="px-4 py-3">
                      A few test USDC and about 0.001 ETH, on Base Sepolia and, for the duplicate
                      test, on Unichain Sepolia too
                    </td>
                    <td className="px-4 py-3 text-ink-2">
                      USDC is the payment; ETH pays the network fee for approve and deposit.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div className="space-y-3">
            <h3 className="text-lg font-semibold">Getting the test funds</h3>
            <ul className="list-disc space-y-2 pl-6 text-[15px] text-ink-2">
              <li>
                <strong>Test USDC:</strong>{" "}
                <a
                  className="text-green underline"
                  href="https://faucet.circle.com/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  faucet.circle.com
                </a>
                . Pick Base Sepolia (and Unichain Sepolia) and paste the client’s address.
              </li>
              <li>
                <strong>Test ETH:</strong> any Base Sepolia or Unichain Sepolia faucet (for example
                the Coinbase Developer Platform faucet, or the one Alchemy or QuickNode runs).
              </li>
              <li>
                <strong>lREACT for the merchant:</strong> from the merchant wallet on Base Sepolia,
                send about 0.002 ETH to the Reactive faucet contract{" "}
                <span className="mono break-all">{FAUCET}</span>. About a minute later the same
                address holds about 0.2 lREACT on Reactive Lasna (1 ETH gives 100 lREACT).
              </li>
              <li>
                Funding a wallet does not change anything inside Tallyback. The Overview page counts
                payments to your invoices, not your wallet balance; check balances in the wallet.
              </li>
            </ul>
          </div>

          <div className="space-y-3">
            <h3 className="text-lg font-semibold">Networks</h3>
            <p className="text-[15px] text-ink-2">
              The app asks your wallet to add each network the first time it is needed. To add them
              by hand:
            </p>
            <div
              className="overflow-x-auto rounded-[10px] border border-line"
              tabIndex={0}
              role="region"
              aria-label="Network settings (scrolls sideways on small screens)"
            >
              <table className="w-full min-w-[34rem] text-left text-sm">
                <thead className="bg-sunken text-ink-3">
                  <tr>
                    <th className="px-4 py-2 font-medium">Network</th>
                    <th className="px-4 py-2 font-medium">Chain ID</th>
                    <th className="px-4 py-2 font-medium">RPC</th>
                    <th className="px-4 py-2 font-medium">Currency</th>
                  </tr>
                </thead>
                <tbody className="mono divide-y divide-line">
                  <tr>
                    <td className="px-4 py-2">Reactive Lasna</td>
                    <td className="px-4 py-2">5318007</td>
                    <td className="px-4 py-2">https://lasna-rpc.rnk.dev/</td>
                    <td className="px-4 py-2">lREACT</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2">Base Sepolia</td>
                    <td className="px-4 py-2">84532</td>
                    <td className="px-4 py-2">https://sepolia.base.org</td>
                    <td className="px-4 py-2">ETH</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2">Unichain Sepolia</td>
                    <td className="px-4 py-2">1301</td>
                    <td className="px-4 py-2">https://sepolia.unichain.org</td>
                    <td className="px-4 py-2">ETH</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <h3 className="pt-2 text-lg font-semibold">Steps</h3>
          <ol className="space-y-6">
            <Step n={1} title="Merchant: sign in">
              <p>
                In the merchant profile, open{" "}
                <Link className="text-green underline" href="/connect">
                  Open app
                </Link>
                , choose your wallet, and sign the message. Signing in is a signature, not a
                transaction, and costs nothing.
              </p>
              <See>the Overview page of your workspace.</See>
            </Step>
            <Step n={2} title="Merchant: create the invoice">
              <p>
                Invoices → New invoice. Enter 1 USDC, tick both Base Sepolia and Unichain Sepolia,
                then Review terms → Switch network → Sign and register. Your wallet switches to
                Reactive Lasna and asks you to confirm one transaction.
              </p>
              <See>
                “Activating” while Reactive opens the invoice on both networks, then “Invoice ready”
                within about a minute, with a payment link to copy.
              </See>
            </Step>
            <Step n={3} title="Client: pay on Base Sepolia">
              <p>
                In the client profile, open the payment link. Choose Base Sepolia → Switch network →
                Approve 1 USDC. The approval is for exactly the invoice amount to the escrow{" "}
                <span className="mono">
                  {ESCROW.slice(0, 6)}…{ESCROW.slice(-4)}
                </span>
                , never unlimited. When it says “Approval confirmed. Now sign the deposit.”, press
                Deposit.
              </p>
              <See>
                “Payment settled.” within about 10 seconds, then a receipt with explorer links.
              </See>
            </Step>
            <Step n={4} title="Client: pay twice, once on each network (the duplicate)">
              <p>
                Create a second invoice as in step 2. As the client, open its link in two tabs. In
                tab 1 choose Base Sepolia and approve; in tab 2 choose Unichain Sepolia and approve.
                Then press Deposit in tab 1 and straight away in tab 2. This is the client who pays,
                sees “pending” and pays again on the other network.
              </p>
              <See>
                one deposit paid to the merchant and the other refunded in full, back on the network
                it came from. Reactive pays the first qualifying deposit it sees; either network can
                win.
              </See>
            </Step>
            <Step n={5} title="Merchant: check the records">
              <p>
                Reload the invoice. Payments and Refunds list each deposit with its Reactive
                decision and the callback that moved the money.
              </p>
              <See>
                the invoice marked Paid only after the release confirmed, the merchant wallet up by
                exactly 1 USDC, and the refund listed under Refunds.
              </See>
            </Step>
          </ol>
        </section>

        <section aria-labelledby="trouble" className="space-y-4">
          <H2 id="trouble">If something looks wrong</H2>
          <dl className="space-y-4 text-[15px]">
            <div>
              <dt className="font-semibold">
                “The automation has insufficient network funds” or “Fresh payments are paused”
              </dt>
              <dd className="mt-1 text-ink-2">
                The Reactive contract pays for its callbacks from an lREACT balance on Lasna. When
                it runs low, new invoices may not open. Payments already made stay safe in escrow
                and settle once it is topped up. The status is on the{" "}
                <Link className="text-green underline" href="/proof#health">
                  proof page
                </Link>
                .
              </dd>
            </div>
            <div>
              <dt className="font-semibold">
                The wallet says “insufficient funds” when registering
              </dt>
              <dd className="mt-1 text-ink-2">
                The merchant needs about 0.13 lREACT available on Reactive Lasna, even though the
                transaction costs less. Send a little more Base Sepolia ETH to the faucet contract.
              </dd>
            </div>
            <div>
              <dt className="font-semibold">My balance does not show in Overview</dt>
              <dd className="mt-1 text-ink-2">
                Overview counts payments to your invoices. It never reads your wallet balance.
              </dd>
            </div>
            <div>
              <dt className="font-semibold">A deposit shows “Status is temporarily unavailable”</dt>
              <dd className="mt-1 text-ink-2">
                The page could not reach the server for a moment; it does not mean the deposit
                failed. Do not pay again. Open the explorer link on the page to check it.
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </PublicShell>
  );
}
