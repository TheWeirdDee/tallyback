import type { Metadata } from "next";
import Link from "next/link";
import { chainLabel, explorerTxUrl } from "@tallyback/shared";
import { PublicShell } from "../../components/site";
import { Badge, Banner, Card, EmptyState, HashText } from "../../components/ui";
import { FlowDiagram } from "../../components/flow-diagram";
import { LiveHealth } from "../../components/live-health";
import { serverGet, type ProofRun } from "../../lib/server";
import { utc } from "../../lib/format";
import type { Deployment } from "../../lib/queries";

export const metadata: Metadata = {
  title: "Proof",
  description:
    "Deployed contract addresses, recorded testnet runs with transaction receipts, and live network status.",
};
export const dynamic = "force-dynamic";

const SCENARIOS: Record<string, string> = {
  "normal-base": "One payment on Base Sepolia",
  "normal-unichain": "One payment on Unichain Sepolia",
  "competing-deposits": "Two deposits on two networks, one winner",
  "partial-then-exact": "Partial deposit returned, then exact payment settles",
  excess: "Overpayment: invoice settles, excess returned",
  expiry: "Invoice reaches its deadline and the escrows close",
  cancel: "Cancellation, then a refused deposit",
  "callback-recovery": "Delivery fails, then the same action is retried",
  "reemit-replay": "Acknowledgement replayed without a second transfer",
  "backend-offline": "Settlement completes with the app server stopped",
};

export default async function ProofPage({
  searchParams,
}: {
  searchParams: Promise<{ scenario?: string }>;
}) {
  const { scenario } = await searchParams;
  const [runs, dep] = await Promise.all([
    serverGet<ProofRun[]>("/public/proof", 0),
    serverGet<Deployment>("/public/deployment", 0),
  ]);
  const all = runs ?? [];
  const shown = scenario ? all.filter((r) => r.scenario === scenario) : all;
  const kinds = (r: ProofRun) => String(r.conditions.kind ?? "live-testnet");
  const live = all.filter((r) => kinds(r) === "live-testnet");
  const passed = live.filter((r) => r.status === "passed");

  return (
    <PublicShell>
      <div className="mx-auto w-full max-w-6xl space-y-12 px-4 py-10 sm:px-6 sm:py-14">
        <header className="max-w-3xl">
          <h1 className="text-4xl font-semibold tracking-tight">Proof</h1>
          <p className="mt-3 text-lg text-ink-2">
            Everything on this page can be checked without trusting this website: contract
            addresses, transaction receipts and network status. Testnet only.
          </p>
        </header>

        <section aria-labelledby="how-h">
          <h2 id="how-h" className="mb-4 text-2xl font-semibold">
            How a payment is decided
          </h2>
          <FlowDiagram />
        </section>

        <section aria-labelledby="contracts-h" id="contracts">
          <h2 id="contracts-h" className="mb-4 text-2xl font-semibold">
            Deployed contracts
          </h2>
          {!dep ? (
            <Banner tone="amber" title="Deployment details are unavailable right now." live="off">
              The API did not respond. Try again shortly.
            </Banner>
          ) : (
            <>
              {dep.kind !== "testnet" ? (
                <div className="mb-4">
                  <Banner
                    tone="amber"
                    title="This server is running an isolated test deployment, not the public testnets."
                  />
                </div>
              ) : null}
              <ul className="grid gap-4 md:grid-cols-3">
                {dep.contracts.map((c) => (
                  <li key={`${c.role}-${c.chainId}`}>
                    <Card as="article" className="h-full">
                      <h3 className="font-semibold">{c.role}</h3>
                      <p className="text-sm text-ink-2">{c.network}</p>
                      <dl className="mt-3 space-y-2 text-sm">
                        <div>
                          <dt className="text-ink-3">Address</dt>
                          <dd>
                            <HashText value={c.address} chainId={c.chainId} kind="address" />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-ink-3">Deployment transaction</dt>
                          <dd>
                            <HashText value={c.deployTx} chainId={c.chainId} />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-ink-3">Source verification</dt>
                          <dd>
                            {c.verification.status === "verified" ? (
                              <>
                                Verified
                                {c.verification.verifier ? ` on ${c.verification.verifier}` : ""}
                                {c.verification.url ? (
                                  <>
                                    {" "}
                                    (
                                    <a
                                      className="text-green underline"
                                      href={c.verification.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                    >
                                      view source
                                      <span className="sr-only"> (opens in a new tab)</span>
                                    </a>
                                    )
                                  </>
                                ) : null}
                              </>
                            ) : (
                              <Badge tone="amber">
                                {c.verification.status === "pending"
                                  ? "Not verified yet"
                                  : c.verification.status}
                              </Badge>
                            )}
                          </dd>
                        </div>
                      </dl>
                    </Card>
                  </li>
                ))}
              </ul>
              <p className="mt-4 text-sm text-ink-2">
                Built with Solidity {dep.compiler.solc}, EVM {dep.compiler.evmVersion}, optimizer
                runs {dep.compiler.optimizerRuns}
                {dep.compiler.viaIR ? ", via IR" : ""}. Source commit{" "}
                <span className="mono">{dep.sourceCommit.slice(0, 12)}</span>. Contracts are not
                upgradeable and have no administrator that can move deposits.
              </p>
            </>
          )}
        </section>

        <section aria-labelledby="runs-h" id="runs">
          <h2 id="runs-h" className="mb-2 text-2xl font-semibold">
            Recorded runs
          </h2>
          <p className="mb-4 max-w-3xl text-ink-2">
            Each run is a real sequence of transactions that was recorded once and stored. Opening a
            run shows those receipts, not a live replay.
          </p>
          {runs === null ? (
            <Banner tone="amber" title="Recorded runs are unavailable right now." live="off">
              The API did not respond. Try again shortly.
            </Banner>
          ) : all.length === 0 ? (
            <EmptyState
              title="No verified runs have been recorded yet."
              body="Runs appear here only after they have been executed on the public testnets and checked against the chains."
            />
          ) : (
            <>
              <p className="mb-4 text-[15px]">
                <span className="num font-semibold">{passed.length}</span> of{" "}
                <span className="num font-semibold">{live.length}</span> recorded testnet runs
                passed independent verification.
              </p>
              <nav aria-label="Filter runs by scenario" className="mb-4 flex flex-wrap gap-2">
                <Link
                  href="/proof#runs"
                  className={`rounded-full border px-3 py-1.5 text-sm ${!scenario ? "border-ink-2 bg-raised font-medium" : "border-line-strong"}`}
                  aria-current={!scenario ? "page" : undefined}
                >
                  All scenarios
                </Link>
                {[...new Set(all.map((r) => r.scenario))].map((s) => (
                  <Link
                    key={s}
                    href={`/proof?scenario=${s}#runs`}
                    className={`rounded-full border px-3 py-1.5 text-sm ${scenario === s ? "border-ink-2 bg-raised font-medium" : "border-line-strong"}`}
                    aria-current={scenario === s ? "page" : undefined}
                  >
                    {SCENARIOS[s] ?? s}
                  </Link>
                ))}
              </nav>
              <ul className="space-y-3">
                {shown.map((r) => (
                  <li key={r.runId}>
                    <Card as="article">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="font-semibold">
                            <Link
                              className="text-green underline underline-offset-4"
                              href={`/proof/${r.runId}`}
                            >
                              {SCENARIOS[r.scenario] ?? r.scenario}
                            </Link>
                          </h3>
                          <p className="mt-1 text-sm text-ink-2">
                            Run <span className="mono break-all">{r.runId}</span>. Recorded{" "}
                            {utc(r.startedAt)}.
                          </p>
                          <p className="mt-1 text-sm text-ink-2">
                            Networks:{" "}
                            {Array.from(new Set(r.links.map((l) => l.chainId)))
                              .map((c) => chainLabel(c))
                              .join(", ")}
                            .
                          </p>
                        </div>
                        <div className="flex gap-2">
                          {kinds(r) === "isolated-test" ? (
                            <Badge tone="amber">Isolated test, not live</Badge>
                          ) : (
                            <Badge tone="neutral">Testnet</Badge>
                          )}
                          <Badge
                            tone={
                              r.status === "passed"
                                ? "green"
                                : r.status === "failed"
                                  ? "red"
                                  : "amber"
                            }
                            icon={r.status === "passed" ? "✓" : r.status === "failed" ? "✕" : "◔"}
                          >
                            {r.status === "passed"
                              ? "Passed"
                              : r.status === "failed"
                                ? "Failed"
                                : "Incomplete"}
                          </Badge>
                        </div>
                      </div>
                      {r.links[0] ? (
                        <p className="mt-3 text-sm">
                          First transaction:{" "}
                          <a
                            className="mono text-green underline"
                            href={explorerTxUrl(r.links[0].chainId, r.links[0].txHash)}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {r.links[0].txHash.slice(0, 14)}...
                            <span className="sr-only"> (opens in a new tab)</span>
                          </a>
                        </p>
                      ) : null}
                    </Card>
                  </li>
                ))}
              </ul>
              {shown.length === 0 ? (
                <p className="mt-4 text-ink-2">No recorded run for that scenario yet.</p>
              ) : null}
            </>
          )}
        </section>

        <section aria-labelledby="health-h" id="health">
          <h2 id="health-h" className="mb-4 text-2xl font-semibold">
            Network status
          </h2>
          <LiveHealth />
        </section>
      </div>
    </PublicShell>
  );
}
