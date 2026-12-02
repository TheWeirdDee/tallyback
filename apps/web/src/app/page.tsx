import Link from "next/link";
import { FlowDiagram } from "../components/flow-diagram";
import { PublicShell } from "../components/site";
import { LinkButton, TestnetChip } from "../components/ui";
import { PAYMENT_CHAINS, explorerTxUrl } from "@tallyback/shared";
import { serverGet, type ProofRun } from "../lib/server";
import { utc } from "../lib/format";

export const revalidate = 30;

const SCENARIO_LABEL: Record<string, string> = {
  "normal-base": "One payment on Base Sepolia",
  "normal-unichain": "One payment on Unichain Sepolia",
  "competing-deposits": "Two competing deposits, one on each network",
  excess: "A payment above the invoice amount",
  "partial-then-exact": "A partial payment, then the exact amount",
  expiry: "An invoice reaching its deadline",
  cancel: "A cancellation",
  "callback-recovery": "Recovery after a failed delivery",
  "reemit-replay": "Replaying a lost event",
  "backend-offline": "Settlement with the application server stopped",
};

export default async function Home() {
  const runs = await serverGet<ProofRun[]>("/public/proof");
  const live = (runs ?? []).filter(
    (r) => (r.conditions.kind as string) === "live-testnet" && r.status === "passed",
  );
  const latest = live[0] ?? null;

  return (
    <PublicShell>
      {/* 1. Hero */}
      <section
        aria-labelledby="hero-title"
        className="mx-auto max-w-6xl px-4 pb-16 pt-12 sm:px-6 sm:pt-16 lg:pt-20"
      >
        <div className="grid items-center gap-10 lg:grid-cols-[1.05fr_1fr] lg:gap-14">
          <div>
            <p className="text-[15px] font-medium text-green">
              Stablecoin invoicing on Base and Unichain
            </p>
            <h1
              id="hero-title"
              className="mt-3 text-[40px] font-semibold leading-[1.05] sm:text-5xl lg:text-[56px]"
            >
              One USDC invoice. Two ways to pay.
            </h1>
            <p className="mt-5 max-w-xl text-lg text-ink-2">
              Let your client choose Base or Unichain. Track the payment in one invoice and
              automatically return duplicate or excess deposits.
            </p>
            <div className="mt-7 flex flex-wrap items-center gap-3">
              <LinkButton href="/connect">Create a testnet invoice</LinkButton>
              <LinkButton href="/proof" variant="secondary">
                See a real payment loop
              </LinkButton>
            </div>
            <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-ink-2">
              <TestnetChip />
              <span>Networks: {PAYMENT_CHAINS.map((c) => c.name).join(" and ")}. USDC only.</span>
            </div>
          </div>
          <FlowDiagram />
        </div>
      </section>

      {/* 2. Problem */}
      <section aria-labelledby="problem-title" className="border-y border-line bg-sunken">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-16 sm:px-6 md:grid-cols-[1fr_1.2fr] md:gap-14">
          <h2 id="problem-title" className="text-3xl font-semibold sm:text-4xl">
            One invoice should not create two payments.
          </h2>
          <div>
            <p className="text-lg text-ink-2">
              Payment retries and separate networks can leave merchants with extra deposits to
              reconcile. Tallyback holds payments until one settlement decision is made.
            </p>
            <p className="mt-4 text-ink-2">
              A client who pays on one network, gets no confirmation and pays again on another is
              not a rare case to design away. It is an ordinary retry. The cost lands on the
              merchant, who has to find the extra deposit and send it back.
            </p>
            <p className="mt-5">
              <Link
                href="/docs#settlement"
                className="font-medium text-green underline underline-offset-4"
              >
                Read how settlement works
              </Link>
            </p>
          </div>
        </div>
      </section>

      {/* 3. How it works */}
      <section aria-labelledby="how-title" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
        <h2 id="how-title" className="max-w-2xl text-3xl font-semibold sm:text-4xl">
          How an invoice gets paid
        </h2>
        <ol className="mt-10 grid gap-8 md:grid-cols-3">
          {[
            {
              t: "Create an invoice",
              b: "Set the amount, the deadline and a receiving wallet for each network. Sign once with your wallet. The terms are fixed from that moment, so nobody, including us, can redirect the money.",
            },
            {
              t: "Choose a payment network",
              b: "Your client opens one link and pays from the network where they already hold USDC. Their deposit waits in a contract on that network. Nothing is bridged or converted.",
            },
            {
              t: "Settle once and return the rest",
              b: "A contract on Reactive Lasna commits the first qualifying payment. The invoice amount is released to you on that payment's network. Duplicates and any excess are sent back to the wallet that deposited them.",
            },
          ].map((s, i) => (
            <li key={s.t} className="border-t-2 border-green pt-5">
              <p className="text-sm font-medium text-ink-3">Step {i + 1}</p>
              <h3 className="mt-1 text-xl font-semibold">{s.t}</h3>
              <p className="mt-2 text-ink-2">{s.b}</p>
            </li>
          ))}
        </ol>
        <dl className="mt-12 grid gap-x-10 gap-y-5 rounded-[10px] border border-line bg-surface p-6 sm:grid-cols-2">
          {[
            [
              "Deposited",
              "Your client's USDC is inside the escrow on their network. It has not reached anyone.",
            ],
            [
              "Decided",
              "Reactive has committed one payment. The decision is recorded and cannot change.",
            ],
            [
              "Delivered",
              "Reactive has asked each network to move the funds. This takes its own time and can be retried.",
            ],
            [
              "Confirmed",
              "The transfer happened on the network. Only then does an invoice show as paid.",
            ],
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="font-semibold">{k}</dt>
              <dd className="text-ink-2">{v}</dd>
            </div>
          ))}
        </dl>
      </section>

      {/* 4. Proof */}
      <section aria-labelledby="proof-title" className="border-y border-line bg-sunken">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <h2 id="proof-title" className="text-3xl font-semibold sm:text-4xl">
              Follow every payment and refund.
            </h2>
            <LinkButton href="/proof" variant="secondary">
              Open transaction evidence
            </LinkButton>
          </div>
          {latest ? (
            <div className="mt-8 rounded-[10px] border border-line bg-surface p-5 sm:p-6">
              <p className="text-sm text-ink-2">
                Verified testnet run recorded {utc(latest.startedAt)}. These are actual transaction
                receipts, not a live replay.
              </p>
              <h3 className="mt-2 text-xl font-semibold">
                {SCENARIO_LABEL[latest.scenario] ?? latest.scenario}
              </h3>
              <ul className="mt-4 divide-y divide-line">
                {latest.links.slice(0, 8).map((l) => (
                  <li
                    key={`${l.chainId}-${l.txHash}-${l.label}`}
                    className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[15px]"
                  >
                    <span>{l.label}</span>
                    <a
                      className="mono text-green underline underline-offset-2"
                      href={explorerTxUrl(l.chainId, l.txHash)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {l.txHash.slice(0, 10)}...{l.txHash.slice(-6)}
                      <span className="sr-only"> (opens in a new tab)</span>
                    </a>
                  </li>
                ))}
              </ul>
              <p className="mt-4 text-sm">
                <Link
                  className="font-medium text-green underline underline-offset-4"
                  href={`/proof/${latest.runId}`}
                >
                  See the full trace for this run
                </Link>
              </p>
            </div>
          ) : (
            <div className="mt-8 rounded-[10px] border border-dashed border-line-strong bg-surface p-6">
              <p className="font-semibold">No verified testnet run yet.</p>
              <p className="mt-1 text-ink-2">
                This page shows real transaction receipts from the deployed contracts as soon as a
                run is recorded. Nothing here is simulated.
              </p>
            </div>
          )}
        </div>
      </section>

      {/* 5. Product features */}
      <section aria-labelledby="features-title" className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
        <h2 id="features-title" className="max-w-2xl text-3xl font-semibold sm:text-4xl">
          Invoices that reconcile themselves
        </h2>
        <div className="mt-10 grid gap-x-12 gap-y-8 md:grid-cols-2">
          {[
            [
              "Merchant records",
              "Every invoice, deposit, release and refund is listed with its transaction links, exportable as CSV with raw and formatted amounts.",
            ],
            [
              "Customer receipts",
              "Each payer gets a receipt that shows what was due, what was deposited, what was released and what was returned, built from on-chain records.",
            ],
            [
              "Expiry and cancellation",
              "Set a deadline, or cancel an unpaid invoice. A payment Reactive already accepted still settles, and the page says so.",
            ],
            [
              "Recovery you can see",
              "If a delivery fails, the decision stays recorded and the funds stay in escrow. The same action can be retried, and it cannot pay twice.",
            ],
            [
              "An API and signed webhooks",
              "Create drafts with an idempotency key, receive an unsigned registration transaction, and fulfil orders only from a confirmed settlement event.",
            ],
            [
              "No custody by us",
              "Funds sit in contract escrow. Our servers display and notify. They cannot choose a winner, change a recipient or move money.",
            ],
          ].map(([t, b]) => (
            <div key={t}>
              <h3 className="text-lg font-semibold">{t}</h3>
              <p className="mt-1.5 text-ink-2">{b}</p>
            </div>
          ))}
        </div>
        <p className="mt-10 max-w-2xl text-ink-2">
          No bridge required for these native-chain deposits. Network fees and availability still
          apply.
        </p>
      </section>

      {/* 6. Final CTA */}
      <section aria-labelledby="cta-title" className="bg-green text-white">
        <div className="mx-auto max-w-6xl px-4 py-16 text-center sm:px-6">
          <h2 id="cta-title" className="mx-auto max-w-2xl text-3xl font-semibold sm:text-4xl">
            Create your first testnet invoice.
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-lg text-white/85">
            Use your own wallet, share a payment link and inspect the actual settlement.
          </p>
          <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/connect"
              className="inline-flex min-h-11 items-center rounded-lg bg-white px-5 py-2.5 font-medium text-green-strong hover:bg-green-soft"
            >
              Open merchant workspace
            </Link>
            <Link
              href="/docs"
              className="inline-flex min-h-11 items-center rounded-lg border border-white/60 px-5 py-2.5 font-medium text-white hover:bg-white/10"
            >
              Read developer docs
            </Link>
          </div>
          <p className="mt-5 text-sm text-white/80">Testnet · No real funds</p>
        </div>
      </section>
    </PublicShell>
  );
}
