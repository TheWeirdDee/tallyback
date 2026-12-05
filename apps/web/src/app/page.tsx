import Link from "next/link";
import type { ReactNode } from "react";
import { PublicShell } from "../components/site";
import { SOURCE_URL } from "../lib/links";
import { LinkButton } from "../components/ui";
import { Faq, type FaqItem } from "../components/faq";
import {
  evidenceRunSchema,
  explorerTxUrl,
  formatUsdc,
  type EvidenceRun,
  type EvidenceStep,
} from "@tallyback/shared";
import { raceOutcome, uniqueTransactions } from "../lib/settlement";
import { serverGet, type ProofRun } from "../lib/server";
import { utc } from "../lib/format";

export const revalidate = 30;
export const metadata = { alternates: { canonical: "/" } };

const SCENARIO_LABEL: Record<string, string> = {
  "competing-deposits": "Two competing deposits, one on each network",
  "normal-base": "One payment on Base Sepolia",
  "normal-unichain": "One payment on Unichain Sepolia",
  excess: "A payment above the invoice amount",
  "partial-then-exact": "A partial payment, then the exact amount",
  expiry: "An invoice reaching its deadline",
  cancel: "A cancellation",
  "callback-recovery": "Recovery after a failed delivery",
  "reemit-replay": "Replaying a lost event",
  "backend-offline": "Settlement with the application server stopped",
};

const NET: Record<number, { name: string; dot: string }> = {
  84532: { name: "Base Sepolia", dot: "#8ab8f5" },
  1301: { name: "Unichain Sepolia", dot: "#f0a6ca" },
  5318007: { name: "Reactive Lasna", dot: "#6fdba5" },
};

type Outcome = "Deposited" | "Decided" | "Released" | "Refunded";

/**
 * The six steps of a recorded race, built from its decoded events: each deposit is joined to its Lasna
 * decision by depositId, and the decision's release or refund operation to the escrow callback that
 * applied it. Networks and amounts come from the events, so the story is right whichever network won.
 */
function raceSteps(record: EvidenceRun) {
  const o = raceOutcome(record);
  if (!o) return [];
  const { winner: w, loser: l } = o;
  const net = (id: number) => NET[id]?.name ?? `chain ${id}`;
  const amt = (raw: bigint) => `${formatUsdc(raw)} USDC`;
  const link = (s: EvidenceStep) => ({ chainId: s.chainId, txHash: s.txHash });
  return [
    {
      title: `Deposit of ${amt(w.amountRaw)} into the ${net(w.originChainId)} escrow`,
      outcome: "Deposited" as Outcome,
      link: link(w.deposit!),
    },
    {
      title: `A second deposit of ${amt(l.amountRaw)} for the same invoice on ${net(l.originChainId)}`,
      outcome: "Deposited" as Outcome,
      link: link(l.deposit!),
    },
    {
      title: `Reactive Lasna commits the ${net(w.originChainId)} deposit as the payment`,
      outcome: "Decided" as Outcome,
      link: link(w.decision),
    },
    {
      title: `Reactive Lasna marks the ${net(l.originChainId)} deposit for return`,
      outcome: "Decided" as Outcome,
      link: link(l.decision),
    },
    {
      title: `The ${net(w.release!.chainId)} escrow releases ${amt(w.releaseRaw)} to the merchant`,
      outcome: "Released" as Outcome,
      link: link(w.release!),
    },
    {
      title: `The ${net(l.refund!.chainId)} escrow returns ${amt(l.refundRaw)} to its payer`,
      outcome: "Refunded" as Outcome,
      link: link(l.refund!),
    },
  ];
}

/** One line a judge can check against the explorer links: what was paid where, what went back where. */
function raceHeadline(record: EvidenceRun) {
  const o = raceOutcome(record)!;
  const net = (id: number) => NET[id]?.name ?? `chain ${id}`;
  return `${formatUsdc(o.winner.releaseRaw)} USDC paid to the merchant on ${net(o.winner.release!.chainId)} · ${formatUsdc(o.loser.refundRaw)} USDC refunded on ${net(o.loser.refund!.chainId)}`;
}

/** The newest passed race whose record joins up into a complete payout and refund. */
async function featuredRace(live: ProofRun[]) {
  for (const run of live.filter((r) => r.scenario === "competing-deposits").slice(0, 3)) {
    const data = await serverGet<{ record: unknown }>(
      `/public/proof/${encodeURIComponent(run.runId)}`,
    );
    const parsed = evidenceRunSchema.safeParse(data?.record);
    if (!parsed.success) continue;
    const steps = raceSteps(parsed.data);
    if (steps.length) return { run, record: parsed.data, steps };
  }
  return null;
}

export default async function Home() {
  const runs = await serverGet<ProofRun[]>("/public/proof");
  const live = (runs ?? []).filter(
    (r) => (r.conditions.kind as string) === "live-testnet" && r.status === "passed",
  );
  const featured = await featuredRace(live);
  const race = featured?.run ?? null;
  const steps = featured?.steps ?? [];
  const scenarios = [...new Map(live.map((r) => [r.scenario, r])).values()];

  return (
    <PublicShell>
      {/* Hero */}
      <section
        aria-labelledby="hero-title"
        className="relative overflow-hidden border-b border-line"
      >
        <div aria-hidden="true" className="tb-grid pointer-events-none absolute inset-0" />
        <div className="relative mx-auto grid max-w-6xl items-center gap-12 px-4 pb-20 pt-14 sm:px-6 lg:grid-cols-[1.1fr_1fr] lg:pt-20">
          <div>
            <Eyebrow>Tallyback · USDC invoices on Reactive Omni</Eyebrow>
            <h1
              id="hero-title"
              className="mt-5 text-[44px] font-semibold leading-[1.02] tracking-[-0.03em] sm:text-6xl lg:text-[60px]"
            >
              One USDC invoice.
              <br />
              Get paid once.
            </h1>
            <p className="mt-6 max-w-xl text-lg text-ink-2">
              Give clients one payment link for Base Sepolia or Unichain Sepolia. If they pay twice,
              Tallyback settles one payment and returns the duplicate on the network it came from.
            </p>
            <ul className="mt-6 grid max-w-xl gap-x-6 gap-y-2 text-[15px] text-ink-2 sm:grid-cols-2">
              {[
                "Client picks the network",
                "One payment settles, decided on-chain",
                "Duplicates and excess go back",
                "Every step has a transaction link",
              ].map((t) => (
                <li key={t} className="flex items-center gap-2">
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-green" />
                  {t}
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <LinkButton href="/connect">Create a testnet invoice</LinkButton>
              <LinkButton
                href={race ? `/proof/${race.runId}` : "/proof"}
                variant="secondary"
                className="bg-transparent"
              >
                View a recorded run
              </LinkButton>
            </div>
            <p className="mt-5 text-sm text-ink-3">
              <span className="mr-2 inline-flex items-center rounded-full border border-amber/40 bg-amber-soft px-2 py-0.5 text-xs font-medium text-amber">
                Testnet
              </span>
              Circle test USDC only. No real funds.
            </p>
          </div>
          <RaceCard runHref={race ? `/proof/${race.runId}` : "/proof"} />
        </div>
      </section>

      {/* Product preview */}
      <section aria-label="Merchant view preview" className="border-b border-line bg-sunken">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <MerchantPreview />
          <p className="mt-3 text-center text-xs text-ink-3">
            Illustrative merchant view. The app shows the same states for your own invoices.
          </p>
        </div>
      </section>

      {/* 01 Who it is for */}
      <section aria-labelledby="who-title" className="border-b border-line">
        <div className="mx-auto grid max-w-6xl gap-12 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:gap-16">
          <div>
            <Eyebrow>01 / Who it is for</Eyebrow>
            <h2
              id="who-title"
              className="mt-4 text-4xl font-semibold tracking-[-0.02em] sm:text-5xl"
            >
              Your client paid twice.
              <br />
              <span className="text-ink-3">You get paid once.</span>
            </h2>
            <p className="mt-6 max-w-md text-lg text-ink-2">
              For merchants and freelancers who invoice in USDC and let clients pay from the network
              where their funds already are.
            </p>
          </div>
          <ol className="space-y-px overflow-hidden rounded-xl border border-line bg-line">
            {[
              [
                "10:02",
                "Your client pays on Base",
                "Their wallet shows the transaction as pending. Nothing has confirmed yet.",
              ],
              [
                "10:04",
                "They try again on Unichain",
                "It is an ordinary retry. The invoice now has two deposits on two networks.",
              ],
              [
                "Today",
                "You reconcile it by hand",
                "Find the extra deposit, work out who sent it, and send it back on the right network.",
              ],
              [
                "Tallyback",
                "It reconciles itself",
                "The first qualifying deposit settles the invoice. The second goes back to the wallet that sent it, on its own network.",
              ],
            ].map(([when, t, b], i) => (
              <li key={t} className={`bg-surface p-5 ${i === 3 ? "bg-raised" : ""}`}>
                <p
                  className={`mono text-xs uppercase tracking-wider ${i === 3 ? "text-green" : "text-ink-3"}`}
                >
                  {when}
                </p>
                <p className="mt-1 font-semibold">{t}</p>
                <p className="mt-1 text-[15px] text-ink-2">{b}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {/* 02 How it works */}
      <section
        id="how-it-works"
        aria-labelledby="how-title"
        className="scroll-mt-20 border-b border-line"
      >
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="grid gap-6 lg:grid-cols-[1fr_1fr] lg:items-end">
            <div>
              <Eyebrow>02 / How it works</Eyebrow>
              <h2
                id="how-title"
                className="mt-4 text-4xl font-semibold tracking-[-0.02em] sm:text-5xl"
              >
                Two networks.
                <br />
                One decision.
              </h2>
            </div>
            <p className="max-w-md text-lg text-ink-2 lg:justify-self-end">
              Deposits wait in an escrow on the client&apos;s network. A Reactive contract watches
              both escrows, commits one payment and tells each escrow what to do.
            </p>
          </div>
          <HubDiagram />
          <dl className="mt-10 grid gap-px overflow-hidden rounded-xl border border-line bg-line sm:grid-cols-2 lg:grid-cols-4">
            {[
              [
                "Deposited",
                "The client's USDC is held in escrow on their network until Reactive decides.",
              ],
              [
                "Decided",
                "Reactive Lasna has committed the first qualifying deposit it saw. The decision cannot change.",
              ],
              [
                "Callback requested",
                "Reactive has asked each escrow to release or refund. A failed delivery is retried.",
              ],
              ["Paid", "The release confirmed on-chain. Only then does the invoice show Paid."],
            ].map(([k, v], i) => (
              <div key={k} className="bg-surface p-5">
                <dt className="flex items-center gap-2 font-semibold">
                  <span className="mono text-xs text-ink-3">0{i + 1}</span>
                  {k}
                </dt>
                <dd className="mt-1.5 text-[15px] text-ink-2">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* 03 On-chain proof */}
      <section id="proof" aria-labelledby="proof-title" className="border-b border-line bg-sunken">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div>
              <Eyebrow>03 / On-chain proof</Eyebrow>
              <h2
                id="proof-title"
                className="mt-4 text-4xl font-semibold tracking-[-0.02em] sm:text-5xl"
              >
                Don&apos;t take our word for it.
              </h2>
              <p className="mt-4 max-w-xl text-lg text-ink-2">
                Every step below is a real transaction on a public testnet. Open any of them in the
                network&apos;s explorer.
              </p>
            </div>
            <LinkButton href="/proof" variant="secondary" className="bg-transparent">
              All recorded runs
            </LinkButton>
          </div>

          <div className="mt-10 grid gap-6 lg:grid-cols-[1.5fr_1fr]">
            <div className="rounded-xl border border-line bg-surface">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-4">
                <div>
                  <p className="font-semibold">The two-chain race</p>
                  {featured ? (
                    <p className="mt-0.5 text-[15px] font-medium text-green">
                      {raceHeadline(featured.record)}
                    </p>
                  ) : null}
                  <p className="text-sm text-ink-3">
                    {race
                      ? `Recorded ${utc(race.startedAt)} on the deployed contracts`
                      : "No race recorded yet"}
                  </p>
                </div>
                {race && featured && (
                  <Link
                    href={`/proof/${race.runId}`}
                    className="text-sm font-medium text-green underline underline-offset-4"
                  >
                    Full trace ({uniqueTransactions(featured!.record.steps)} transactions,{" "}
                    {featured!.record.steps.length} events)
                  </Link>
                )}
              </div>
              {steps.length > 0 ? (
                <ol className="divide-y divide-line">
                  {steps.map((s, i) => (
                    <li
                      key={s.link.txHash + s.outcome}
                      className="grid gap-2 px-5 py-4 sm:grid-cols-[auto_1fr_auto] sm:items-center sm:gap-4"
                    >
                      <span className="mono text-xs text-ink-3">0{i + 1}</span>
                      <div>
                        <p className="text-[15px] font-medium">{s.title}</p>
                        <p className="mt-0.5 flex items-center gap-2 text-sm text-ink-3">
                          <Dot chainId={s.link.chainId} />
                          {NET[s.link.chainId]?.name ?? `Chain ${s.link.chainId}`}
                          <span aria-hidden="true">·</span>
                          <a
                            className="mono text-green underline underline-offset-2"
                            href={explorerTxUrl(s.link.chainId, s.link.txHash)}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {s.link.txHash.slice(0, 10)}…{s.link.txHash.slice(-6)}
                            <span className="sr-only"> (opens in a new tab)</span>
                          </a>
                        </p>
                      </div>
                      <OutcomeTag outcome={s.outcome} />
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="px-5 py-6 text-ink-2">
                  Transaction evidence appears here as soon as a passing run is recorded.
                </p>
              )}
            </div>

            <div className="rounded-xl border border-line bg-surface p-5">
              <p className="font-semibold">
                {scenarios.length} scenarios recorded on public testnets
              </p>
              <p className="mt-1 text-sm text-ink-3">
                Each record lists its receipts and decoded events. Re-check them with pnpm
                evidence:verify.
              </p>
              <ul className="mt-4 space-y-1">
                {scenarios.map((r) => (
                  <li key={r.runId}>
                    <Link
                      href={`/proof/${r.runId}`}
                      className="flex items-center justify-between gap-3 rounded-md px-2 py-1.5 text-[15px] text-ink-2 hover:bg-raised hover:text-ink"
                    >
                      <span>{SCENARIO_LABEL[r.scenario] ?? r.scenario}</span>
                      <span aria-hidden="true" className="text-ink-3">
                        →
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </section>

      {/* 04 Comparison */}
      <section aria-labelledby="compare-title" className="border-b border-line">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <div className="grid gap-6 lg:grid-cols-2 lg:items-end">
            <div>
              <Eyebrow>04 / The cost of a retry</Eyebrow>
              <h2
                id="compare-title"
                className="mt-4 text-4xl font-semibold tracking-[-0.02em] sm:text-5xl"
              >
                What happens when a client pays twice.
              </h2>
            </div>
            <p className="max-w-md text-ink-2 lg:justify-self-end">
              The usual ways to take USDC on more than one network, compared on the case that costs
              merchants time.
            </p>
          </div>
          <div
            className="mt-10 overflow-x-auto rounded-xl border border-line"
            tabIndex={0}
            role="region"
            aria-label="Comparison of how each approach handles a duplicate payment"
          >
            <table className="w-full min-w-[720px] text-left text-[15px]">
              <caption className="sr-only">How each approach handles a duplicate payment</caption>
              <thead className="bg-sunken text-xs uppercase tracking-wider text-ink-3">
                <tr>
                  {[
                    "Approach",
                    "Client picks the network",
                    "If they pay twice",
                    "Who returns the extra",
                  ].map((h) => (
                    <th key={h} scope="col" className="px-5 py-3 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {[
                  [
                    "Tallyback",
                    "Base or Unichain, from one link",
                    "One deposit settles the invoice",
                    "The escrow, automatically, on the payer's network",
                  ],
                  [
                    "Separate manual instructions per network",
                    "Yes, from separate addresses",
                    "Both payments land in your wallet",
                    "You, by hand",
                  ],
                  [
                    "A single-network invoice",
                    "No, one network only",
                    "Both payments land in your wallet",
                    "You, by hand",
                  ],
                ].map((row, i) => (
                  <tr key={row[0]} className={i === 0 ? "bg-raised" : "bg-surface"}>
                    {row.map((c, j) => (
                      <td
                        key={j}
                        className={`px-5 py-4 align-top ${j === 0 ? "font-semibold" : "text-ink-2"} ${i === 0 && j > 0 ? "text-ink" : ""}`}
                      >
                        {c}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* 05 FAQ */}
      <Faq items={FAQ} />

      {/* Closing CTA */}
      <section aria-labelledby="cta-title">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <Eyebrow>Tallyback / testnet</Eyebrow>
          <div className="mt-4 flex flex-wrap items-end justify-between gap-8">
            <div>
              <h2
                id="cta-title"
                className="text-4xl font-semibold tracking-[-0.02em] sm:text-5xl lg:text-6xl"
              >
                Send one invoice. Get paid once.
              </h2>
              <p className="mt-4 max-w-xl text-lg text-ink-2">
                Connect a wallet, create a testnet invoice and pay it from either network. Then
                check every step on-chain.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <LinkButton href="/connect">Open app</LinkButton>
              <LinkButton href="/docs" variant="secondary" className="bg-transparent">
                Read the docs
              </LinkButton>
            </div>
          </div>
        </div>
      </section>
    </PublicShell>
  );
}

/* ------------------------------------------------------------------------------- pieces */

function Eyebrow({ children }: { children: ReactNode }) {
  return <p className="mono text-xs uppercase tracking-[0.14em] text-ink-3">{children}</p>;
}

function Dot({ chainId }: { chainId: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block h-2 w-2 rounded-full"
      style={{ background: NET[chainId]?.dot ?? "#8e968f" }}
    />
  );
}

function OutcomeTag({ outcome }: { outcome: Outcome }) {
  const c: Record<Outcome, string> = {
    Deposited: "border-line-strong text-ink-2",
    Decided: "border-line-strong text-ink-2",
    Released: "border-line-strong bg-raised text-green-strong",
    Refunded: "border-blue/50 bg-blue-soft text-blue",
  };
  return (
    <span
      className={`inline-flex w-fit items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${c[outcome]}`}
    >
      {outcome}
    </span>
  );
}

/** Hero illustration: both deposits appear, the decision resolves, one branch releases, one refunds. */
function RaceCard({ runHref }: { runHref: string }) {
  const rows: { chainId: number; who: string; what: string; outcome: Outcome; delay: number }[] = [
    { chainId: 84532, who: "Client", what: "pays 250.00 USDC", outcome: "Deposited", delay: 0.1 },
    {
      chainId: 1301,
      who: "Client, again",
      what: "pays 250.00 USDC",
      outcome: "Deposited",
      delay: 0.6,
    },
    {
      chainId: 5318007,
      who: "Reactive",
      what: "commits the Base payment",
      outcome: "Decided",
      delay: 1.3,
    },
    {
      chainId: 84532,
      who: "Merchant",
      what: "receives 250.00 USDC",
      outcome: "Released",
      delay: 2.0,
    },
    {
      chainId: 1301,
      who: "Client",
      what: "gets 250.00 USDC back",
      outcome: "Refunded",
      delay: 2.5,
    },
  ];
  return (
    <figure className="rounded-2xl border border-line-strong bg-surface p-2 shadow-[0_30px_80px_-30px_rgb(0_0_0/0.8)]">
      <div className="rounded-xl border border-line bg-sunken">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="flex items-center gap-1.5" aria-hidden="true">
            <span className="h-2.5 w-2.5 rounded-full bg-line-strong" />
            <span className="h-2.5 w-2.5 rounded-full bg-line-strong" />
            <span className="h-2.5 w-2.5 rounded-full bg-line-strong" />
          </div>
          <p className="mono text-xs text-ink-3">Example · INV-1042 · 250.00 USDC</p>
        </div>
        <ol className="space-y-2 p-4">
          {rows.map((r) => (
            <li
              key={r.outcome + r.who + r.chainId}
              className="tb-step flex items-center justify-between gap-3 rounded-lg border border-line bg-surface px-3 py-2.5"
              style={{ animationDelay: `${r.delay}s` }}
            >
              <div className="min-w-0">
                <p className="truncate text-[15px]">
                  <span className="font-medium">{r.who}</span>{" "}
                  <span className="text-ink-2">{r.what}</span>
                </p>
                <p className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-3">
                  <Dot chainId={r.chainId} />
                  {NET[r.chainId]!.name}
                </p>
              </div>
              <OutcomeTag outcome={r.outcome} />
            </li>
          ))}
        </ol>
        <div
          className="tb-step flex items-center justify-between gap-3 border-t border-line px-4 py-3 text-sm"
          style={{ animationDelay: "3s" }}
        >
          <span className="font-medium text-green">Invoice paid once</span>
          <Link href={runHref} className="text-ink-2 underline underline-offset-4 hover:text-ink">
            See the real transactions
          </Link>
        </div>
      </div>
      <figcaption className="sr-only">
        Illustration: a client pays the same invoice on Base and on Unichain. Reactive commits the
        Base payment, the merchant receives it, and the Unichain payment is refunded.
      </figcaption>
    </figure>
  );
}

function MerchantPreview() {
  const nav = ["Overview", "Invoices", "Payments", "Refunds", "Analytics", "Health"];
  return (
    <div
      aria-hidden="true"
      className="overflow-hidden rounded-2xl border border-line-strong bg-surface shadow-[0_40px_100px_-40px_rgb(0_0_0/0.9)]"
    >
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <div className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full bg-line-strong" />
          <span className="h-2.5 w-2.5 rounded-full bg-line-strong" />
          <span className="h-2.5 w-2.5 rounded-full bg-line-strong" />
        </div>
        <span className="mono text-xs text-ink-3">tallyback · merchant workspace</span>
        <span className="rounded-full border border-amber/40 bg-amber-soft px-2 py-0.5 text-[10px] font-medium text-amber">
          TESTNET
        </span>
      </div>
      <div className="grid md:grid-cols-[200px_1fr]">
        <div className="hidden border-r border-line bg-sunken p-3 md:block">
          {nav.map((n) => (
            <p
              key={n}
              className={`rounded-md px-3 py-2 text-sm ${n === "Invoices" ? "bg-raised font-medium text-ink" : "text-ink-3"}`}
            >
              {n}
            </p>
          ))}
        </div>
        <div className="p-5 sm:p-7">
          <p className="mono text-xs uppercase tracking-wider text-ink-3">Invoice</p>
          <div className="mt-1 flex flex-wrap items-center justify-between gap-3">
            <p className="text-2xl font-semibold">INV-1042 · Brand design sprint</p>
            <span className="rounded-full border border-line-strong bg-surface px-3 py-1 text-sm font-medium text-green-strong">
              Paid
            </span>
          </div>
          <div className="mt-5 grid gap-3 sm:grid-cols-3">
            {[
              ["Due", "250.00 USDC"],
              ["Released to you", "250.00 USDC · Base"],
              ["Returned to payer", "250.00 USDC · Unichain"],
            ].map(([k, v]) => (
              <div key={k} className="rounded-lg border border-line bg-sunken p-4">
                <p className="text-xs text-ink-3">{k}</p>
                <p className="mt-1 font-semibold">{v}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-sm font-semibold">Timeline</p>
          <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
            {[
              ["Deposit received", "Base Sepolia", "Deposited"],
              ["Deposit received", "Unichain Sepolia", "Deposited"],
              ["Payment committed by Reactive", "Reactive Lasna", "Decided"],
              ["Invoice amount released", "Base Sepolia", "Released"],
              ["Duplicate returned", "Unichain Sepolia", "Refunded"],
            ].map(([t = "", n = "", o]) => (
              <li
                key={t + n}
                className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm"
              >
                <span>
                  {t} <span className="text-ink-3">· {n}</span>
                </span>
                <OutcomeTag outcome={o as Outcome} />
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

/** How it works: deposits on two networks feed one Reactive decision, which fans out to outcomes. */
function HubDiagram() {
  const top = [
    { chainId: 84532, t: "Escrow on Base Sepolia", s: "Client deposits USDC" },
    { chainId: 1301, t: "Escrow on Unichain Sepolia", s: "Client deposits USDC" },
  ];
  const bottom = [
    { t: "Release", s: "Merchant paid on the winning network", tag: "Released" as Outcome },
    { t: "Refund", s: "Duplicate or excess back to its payer", tag: "Refunded" as Outcome },
    { t: "Paid", s: "Shown only after the release confirms", tag: "Decided" as Outcome },
  ];
  return (
    <div className="mt-12 rounded-2xl border border-line bg-sunken p-5 sm:p-8">
      <p className="mono text-xs uppercase tracking-[0.14em] text-ink-3">
        Deposit → decide → release or refund
      </p>
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:mx-auto lg:max-w-3xl">
        {top.map((n) => (
          <div key={n.t} className="rounded-xl border border-line bg-surface p-4 text-center">
            <p className="flex items-center justify-center gap-2 font-semibold">
              <Dot chainId={n.chainId} />
              {n.t}
            </p>
            <p className="mt-1 text-sm text-ink-3">{n.s}</p>
          </div>
        ))}
      </div>
      <Connector />
      <div className="mx-auto max-w-md rounded-xl border border-line-strong bg-surface p-5 text-center">
        <p className="mono text-xs uppercase tracking-[0.14em] text-green">
          Reactive Lasna · InvoiceCoordinator
        </p>
        <p className="mt-2 text-xl font-semibold">Decides once</p>
        <p className="mt-1 text-sm text-ink-2">
          Watches both escrows, commits the first qualifying deposit and requests a callback on each
          network.
        </p>
        <div className="mt-4 flex flex-wrap justify-center gap-2 text-xs">
          {["Cannot pay twice", "Same payload on retry", "Anyone can trigger recovery"].map((c) => (
            <span key={c} className="rounded-full border border-line-strong px-2.5 py-1 text-ink-2">
              {c}
            </span>
          ))}
        </div>
      </div>
      <Connector />
      <div className="grid gap-4 sm:grid-cols-3">
        {bottom.map((n) => (
          <div key={n.t} className="rounded-xl border border-line bg-surface p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="font-semibold">{n.t}</p>
              <OutcomeTag outcome={n.tag} />
            </div>
            <p className="mt-1 text-sm text-ink-3">{n.s}</p>
          </div>
        ))}
      </div>
      <div className="mt-6 grid gap-4 border-t border-line pt-5 text-sm text-ink-2 sm:grid-cols-2">
        <p>
          <span className="font-semibold text-ink">Why Reactive Omni.</span> The decision lives in
          one contract that sees both networks, so no server of ours picks the winner or moves
          funds.
        </p>
        <p>
          <span className="font-semibold text-ink">Nothing is bridged.</span> Each payment is
          released or returned on the network it arrived on, in the same token.
        </p>
      </div>
    </div>
  );
}

function Connector() {
  return (
    <div aria-hidden="true" className="flex justify-center py-2">
      <svg width="2" height="36" viewBox="0 0 2 36">
        <line
          x1="1"
          y1="0"
          x2="1"
          y2="36"
          className="stroke-line-strong"
          strokeWidth="2"
          strokeDasharray="4 4"
        />
      </svg>
    </div>
  );
}

const FAQ: FaqItem[] = [
  {
    q: "What is Tallyback?",
    a: (
      <>
        A USDC invoice your client can pay on Base Sepolia or Unichain Sepolia. Payments wait in an
        escrow on the network they were sent on, a Reactive contract commits exactly one of them to
        you, and anything extra goes back to whoever sent it.
      </>
    ),
  },
  {
    q: "Which networks and tokens can clients pay with?",
    a: (
      <>
        Base Sepolia and Unichain Sepolia, in Circle&apos;s test USDC. The settlement decision runs
        on Reactive Lasna. Everything is testnet; there are no real funds.
      </>
    ),
  },
  {
    q: "How fast does a payment settle?",
    a: (
      <>
        In the recorded live race, 4.4 seconds passed from the client submitting the deposit to the
        merchant&apos;s release confirming on Base Sepolia, including about 2.7 seconds for Reactive
        to observe the deposit and decide. Times were measured by polling every 2 seconds, so treat
        them as approximate. Public RPCs and Reactive can be slower on a busy day.
      </>
    ),
  },
  {
    q: "What if my client pays twice, on both networks?",
    a: (
      <>
        The first qualifying deposit settles the invoice and is released to you on its network. The
        second is returned in full to the wallet that sent it, on the network it was sent on. You do
        nothing. The{" "}
        <Link href="/proof" className="text-green underline underline-offset-4">
          recorded two-chain race
        </Link>{" "}
        shows this with real transactions.
      </>
    ),
  },
  {
    q: "What if they pay too little or too much?",
    a: (
      <>
        A deposit below the invoice amount is returned in full and the invoice stays open for a
        correct payment. A deposit above it settles the invoice: you receive the invoice amount and
        the excess goes back to the payer on the same network.
      </>
    ),
  },
  {
    q: "When does an invoice show Paid?",
    a: (
      <>
        Only after the release to the merchant has confirmed on-chain. A deposit, or Reactive&apos;s
        decision on its own, does not mark an invoice paid.
      </>
    ),
  },
  {
    q: "Where do refunds go?",
    a: (
      <>
        Back to the wallet that made the deposit, on the same network and in the same token. Nothing
        is bridged or converted.
      </>
    ),
  },
  {
    q: "What happens when an invoice expires or is cancelled?",
    a: (
      <>
        The payment link stops taking payments. Once each escrow has closed the invoice, new
        deposits are rejected outright; one that arrived before the close is refunded in full. A
        payment Reactive had already accepted before the deadline or cancellation still settles, and
        the invoice says so.
      </>
    ),
  },
  {
    q: "What happens if a callback fails?",
    a: (
      <>
        The decision stays recorded on Reactive Lasna and the funds stay in escrow. Once it is due,
        anyone can request the same operation again, with the same payload, and it can never pay
        twice. This was{" "}
        <Link href="/proof" className="text-green underline underline-offset-4">
          tested live
        </Link>
        . On the public deployment, scheduled wakeups are off between demo runs to save testnet gas:
        deposits, decisions, releases and refunds still happen immediately, while automatic retries
        and deadline closes run when someone triggers them.
      </>
    ),
  },
  {
    q: "Why does this need Reactive Omni?",
    a: (
      <>
        A contract on Base cannot see Unichain, and the reverse. Without Reactive, a server would
        have to watch both networks and decide who gets paid, which means trusting that server. Here
        one contract on Reactive Lasna sees both escrows, makes the decision and instructs each
        escrow through callbacks, with roughly one-second blocks.
      </>
    ),
  },
  {
    q: "Can I check a payment without trusting this site?",
    a: (
      <>
        Yes. Every step on the proof pages links to the network&apos;s explorer, the contracts are
        verified on Sourcify, and <span className="mono">pnpm evidence:verify</span> re-reads every
        recorded run from the chains. The source is on{" "}
        <a
          href={SOURCE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-green underline underline-offset-4"
        >
          GitHub
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        .
      </>
    ),
  },
  {
    q: "How do I get test funds?",
    a: (
      <>
        Test USDC for both networks comes from{" "}
        <a
          href="https://faucet.circle.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="text-green underline underline-offset-4"
        >
          Circle&apos;s faucet
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        . You also need a little Base Sepolia or Unichain Sepolia ETH for network fees.
      </>
    ),
  },
  {
    q: "Does Tallyback hold my money?",
    a: (
      <>
        No. Funds sit in escrow contracts until Reactive decides. Our servers display status and
        send notifications; they cannot pick a winner, change a recipient or move funds.
      </>
    ),
  },
  {
    q: "Has it been audited?",
    a: (
      <>
        No third-party audit. The contracts are checked with Slither and Mythril, 111 unit, fuzz and
        invariant tests, and ten scenarios run live on public testnets. See{" "}
        <a
          href={`${SOURCE_URL}/blob/main/SECURITY.md`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-green underline underline-offset-4"
        >
          SECURITY.md
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        . Do not use it with real funds.
      </>
    ),
  },
];
