import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  chainLabel,
  evidenceRunSchema,
  explorerTxUrl,
  formatUsdc,
  type EvidenceRun,
  type EvidenceStep,
} from "@tallyback/shared";
import { PublicShell } from "../../../components/site";
import { Badge, Banner, Card, HashText, Table, Td } from "../../../components/ui";
import { serverGetStatus } from "../../../lib/server";
import { settledDeposits, uniqueTransactions } from "../../../lib/settlement";
import { utc } from "../../../lib/format";

export const dynamic = "force-dynamic";
export async function generateMetadata({
  params,
}: {
  params: Promise<{ runId: string }>;
}): Promise<Metadata> {
  const { runId } = await params;
  return { title: `Run ${runId}` };
}

const ms = (v: number | null) =>
  v === null ? "Not captured" : v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`;

export default async function RunPage({ params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  const res = await serverGetStatus<{ run: unknown; record: unknown }>(
    `/public/proof/${encodeURIComponent(runId)}`,
    0,
  );
  if ("missing" in res) notFound();
  if ("unavailable" in res) {
    return (
      <PublicShell>
        <div className="mx-auto max-w-3xl px-4 py-12">
          <h1 className="text-3xl font-semibold">Run {runId}</h1>
          <div className="mt-4">
            <Banner tone="amber" live="off" title="The proof service did not respond.">
              This is a temporary problem, not a missing run. Reload in a moment. Every record is
              also in the repository under evidence/runs.
            </Banner>
          </div>
        </div>
      </PublicShell>
    );
  }
  const parsed = evidenceRunSchema.safeParse(res.data.record);
  if (!parsed.success) {
    return (
      <PublicShell>
        <div className="mx-auto max-w-3xl px-4 py-12">
          <h1 className="text-3xl font-semibold">Run {runId}</h1>
          <div className="mt-4">
            <Banner
              tone="red"
              live="off"
              title="This record could not be validated, so it is not shown."
            />
          </div>
        </div>
      </PublicShell>
    );
  }
  const r: EvidenceRun = parsed.data;
  const partial = r.status !== "passed";
  return (
    <PublicShell>
      <div className="mx-auto w-full max-w-5xl space-y-8 px-4 py-10 sm:px-6 sm:py-14">
        <p>
          <Link className="text-green underline underline-offset-4" href="/proof#runs">
            All recorded runs
          </Link>
        </p>
        <header>
          <h1 className="text-3xl font-semibold tracking-tight">{r.scenario}</h1>
          <p className="mt-2 break-all text-ink-2">
            Run <span className="mono">{r.runId}</span>
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Badge
              tone={r.status === "passed" ? "green" : r.status === "failed" ? "red" : "amber"}
              icon={r.status === "passed" ? "✓" : r.status === "failed" ? "✕" : "◔"}
            >
              {r.status === "passed" ? "Passed" : r.status === "failed" ? "Failed" : "Incomplete"}
            </Badge>
            <Badge tone={r.kind === "live-testnet" ? "neutral" : "amber"}>
              {r.kind === "live-testnet" ? "Live testnets" : "Isolated test, not live"}
            </Badge>
          </div>
        </header>
        <Banner
          tone={partial || r.kind !== "live-testnet" ? "amber" : "green"}
          live="off"
          title={
            r.kind === "live-testnet"
              ? `Verified testnet run recorded ${utc(r.startedAt)}. These are actual transaction receipts, not a live replay.`
              : "This run used a local test harness. It is not evidence about the public networks."
          }
        >
          {partial ? "This trace is partial or failed. Missing steps are not filled in." : null}
        </Banner>

        <Outcome run={r} />

        <Card>
          <h2 className="text-lg font-semibold">Conditions</h2>
          <dl className="mt-3 grid gap-x-8 gap-y-3 text-[15px] sm:grid-cols-2">
            {Object.entries(r.conditions).map(([k, v]) => (
              <div key={k}>
                <dt className="text-sm text-ink-3">{k}</dt>
                <dd className="break-words">
                  {String(v)}
                  {k === "bothDepositsInEscrowBeforeDecision" && r.kind === "live-testnet" ? (
                    <span className="block text-sm text-ink-3">
                      Written by an earlier version of the live script. On public testnets it only
                      means both deposit receipts were seen before the script polled the decision;
                      it does not prove which deposit the coordinator saw first. The decision events
                      above are the record of that.
                    </span>
                  ) : null}
                </dd>
              </div>
            ))}
            <div>
              <dt className="text-sm text-ink-3">Invoice amount</dt>
              <dd className="num">{formatUsdc(BigInt(r.amountRaw))} USDC</dd>
            </div>
            <div>
              <dt className="text-sm text-ink-3">Source commit</dt>
              <dd className="mono break-all">{r.commitSha}</dd>
            </div>
            <div>
              <dt className="text-sm text-ink-3">Deployment</dt>
              <dd className="mono break-all">{r.deploymentId}</dd>
            </div>
            <div>
              <dt className="text-sm text-ink-3">Started</dt>
              <dd>{utc(r.startedAt)}</dd>
            </div>
            <div>
              <dt className="text-sm text-ink-3">Ended</dt>
              <dd>{r.endedAt ? utc(r.endedAt) : "Not recorded"}</dd>
            </div>
          </dl>
        </Card>

        <section aria-labelledby="trace">
          <h2 id="trace" className="text-xl font-semibold">
            Transaction trace
          </h2>
          <p className="mb-3 mt-1 text-sm text-ink-3">
            {r.steps.length} entries from {uniqueTransactions(r.steps)} transactions. A transaction
            can emit several events, so some hashes repeat. Rows are in block-time order per
            network; block clocks on different networks are not a reliable order across them.
          </p>
          <Table
            caption="Transaction trace"
            head={["Step", "Network", "Transaction", "Block", "Block time (UTC)", "Finality"]}
          >
            {r.steps.map((s, i) => (
              <tr key={`${s.txHash}-${i}`}>
                <Td>
                  <span className="font-medium">
                    {i + 1}. {s.label}
                  </span>
                  {s.event ? (
                    <span className="block mono text-sm text-ink-2">{s.event}</span>
                  ) : null}
                </Td>
                <Td>{chainLabel(s.chainId)}</Td>
                <Td>
                  <HashText value={s.txHash} chainId={s.chainId} />
                </Td>
                <Td className="num">
                  {s.blockNumber}
                  {s.logIndex !== null ? (
                    <span className="block text-sm text-ink-3">log {s.logIndex}</span>
                  ) : null}
                </Td>
                <Td className="whitespace-nowrap text-sm">{utc(s.blockTimestamp)}</Td>
                <Td className="capitalize">{s.finality}</Td>
              </tr>
            ))}
          </Table>
          <details className="mt-3 rounded-[10px] border border-line bg-surface p-4">
            <summary className="cursor-pointer font-medium">Raw event fields</summary>
            <ul className="mt-3 space-y-3">
              {r.steps
                .filter((s) => s.fields)
                .map((s, i) => (
                  <li key={`${s.txHash}-f${i}`}>
                    <p className="text-sm font-medium">{s.event ?? s.label}</p>
                    <pre
                      className="mono mt-1 overflow-x-auto rounded-md bg-sunken p-3 text-xs"
                      tabIndex={0}
                    >
                      {JSON.stringify(s.fields, null, 2)}
                    </pre>
                  </li>
                ))}
            </ul>
          </details>
        </section>

        <section aria-labelledby="outcome">
          <h2 id="outcome" className="mb-3 text-xl font-semibold">
            Expected and observed balances
          </h2>
          <Card>
            <dl className="grid gap-4 sm:grid-cols-2">
              <Block title="Balances before" data={r.balances.before} />
              <Block title="Balances after" data={r.balances.after} />
              <Block title="Merchant should receive" data={r.expected.merchantReceivedRaw} />
              <Block title="Should be refunded" data={r.expected.refundedRaw} />
            </dl>
            <p className="mt-3 text-sm text-ink-3">
              Amounts are raw USDC base units (6 decimals) read from the chains. Command to re-check
              these values: see Reproduce below.
            </p>
          </Card>
        </section>

        <section aria-labelledby="timing">
          <h2 id="timing" className="mb-3 text-xl font-semibold">
            Observed timings
          </h2>
          <Card>
            <p className="text-sm text-ink-2">{r.measurements.method}</p>
            <dl className="mt-3 grid gap-4 sm:grid-cols-2">
              <T
                k="Deposit submission to destination receipt"
                v={ms(r.measurements.depositSubmissionToDestinationReceiptMs)}
              />
              <T
                k="Origin receipt to decision observed"
                v={ms(r.measurements.originReceiptToDecisionObservedMs)}
              />
              <T
                k="Decision observed to callback request observed"
                v={ms(r.measurements.decisionObservedToRequestObservedMs)}
              />
              <T
                k="Callback request observed to destination receipt"
                v={ms(r.measurements.requestObservedToDestinationReceiptMs)}
              />
              <T k="Retries" v={String(r.measurements.retries)} />
            </dl>
          </Card>
        </section>

        {r.failures.length ? (
          <section aria-labelledby="fail">
            <h2 id="fail" className="mb-3 text-xl font-semibold">
              Failures
            </h2>
            <ul className="space-y-2">
              {r.failures.map((f, i) => (
                <li key={i}>
                  <Banner tone="red" live="off" title={f.step}>
                    {f.reason}
                  </Banner>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {r.notes ? <p className="text-ink-2">{r.notes}</p> : null}
        {r.reproduce.length ? (
          <section aria-labelledby="repro">
            <h2 id="repro" className="mb-3 text-xl font-semibold">
              Reproduce
            </h2>
            <pre
              className="mono overflow-x-auto rounded-[10px] border border-line bg-sunken p-4 text-sm"
              tabIndex={0}
            >
              {r.reproduce.join("\n")}
            </pre>
          </section>
        ) : null}
      </div>
    </PublicShell>
  );
}

/** What the run settled, above the raw trace: amounts, networks and the three decisive transactions. */
function Outcome({ run }: { run: EvidenceRun }) {
  const settled = settledDeposits(run);
  if (!settled.length) return null;
  const net = (id: number) => chainLabel(id);
  const parts = settled.flatMap((d) => [
    ...(d.releaseRaw > 0n
      ? [
          `${formatUsdc(d.releaseRaw)} USDC released on ${net(d.release?.chainId ?? d.originChainId)}`,
        ]
      : []),
    ...(d.refundRaw > 0n
      ? [`${formatUsdc(d.refundRaw)} USDC refunded on ${net(d.refund?.chainId ?? d.originChainId)}`]
      : []),
  ]);
  return (
    <section aria-labelledby="result" className="rounded-xl border border-line bg-surface p-5">
      <h2 id="result" className="text-sm font-medium text-ink-3">
        Result
      </h2>
      <p className="mt-1 text-xl font-semibold text-green">{parts.join(" · ")}</p>
      <ul className="mt-4 space-y-4">
        {settled.map((d) => (
          <li key={d.depositId}>
            <p className="font-medium">
              {formatUsdc(d.amountRaw)} USDC deposited on {net(d.originChainId)}:{" "}
              {d.releaseRaw > 0n && d.refundRaw > 0n
                ? "part paid, part returned"
                : d.releaseRaw > 0n
                  ? "paid to the merchant"
                  : "returned to the payer"}
            </p>
            <ul className="mt-1 grid gap-1 text-sm sm:grid-cols-3">
              <TxLink label="Origin deposit" s={d.deposit} />
              <TxLink label="Lasna decision" s={d.decision} />
              {d.release ? <TxLink label="Release callback" s={d.release} /> : null}
              {d.refund ? <TxLink label="Refund callback" s={d.refund} /> : null}
              {(d.releaseRaw > 0n && !d.release) || (d.refundRaw > 0n && !d.refund) ? (
                <li className="text-amber">Callback receipt not in this record</li>
              ) : null}
            </ul>
          </li>
        ))}
      </ul>
      <p className="mt-4 text-sm text-ink-3">
        Joined from the events: deposit to decision by depositId, decision to callback by its
        release or refund operation id.
      </p>
    </section>
  );
}

function TxLink({ label, s }: { label: string; s: EvidenceStep | null }) {
  if (!s) return <li className="text-ink-3">{label}: not in this record</li>;
  return (
    <li>
      <span className="text-ink-3">{label}: </span>
      <a
        className="mono text-green underline underline-offset-2"
        href={explorerTxUrl(s.chainId, s.txHash)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {s.txHash.slice(0, 10)}…{s.txHash.slice(-6)}
        <span className="sr-only"> on {chainLabel(s.chainId)} (opens in a new tab)</span>
      </a>
    </li>
  );
}

function Block({ title, data }: { title: string; data: Record<string, string> }) {
  const rows = Object.entries(data);
  return (
    <div>
      <dt className="text-sm font-medium">{title}</dt>
      <dd className="mt-1">
        {rows.length === 0 ? (
          <span className="text-ink-3">None recorded</span>
        ) : (
          <ul className="space-y-1 text-sm">
            {rows.map(([k, v]) => (
              <li key={k} className="break-all">
                <span className="text-ink-3">{k}: </span>
                <span className="mono num">{v}</span>
              </li>
            ))}
          </ul>
        )}
      </dd>
    </div>
  );
}
function T({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="text-sm text-ink-3">{k}</dt>
      <dd className="num font-medium">{v}</dd>
    </div>
  );
}
