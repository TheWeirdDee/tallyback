"use client";

import { useState } from "react";
import { PAYMENT_CHAINS } from "@tallyback/shared";
import {
  Banner,
  Card,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Select,
  Table,
  Td,
} from "../../../components/ui";
import { PageTitle } from "../../../components/app-shell";
import { useSession } from "../../../lib/session";
import { useGet } from "../../../lib/queries";
import { secondsLabel, usdc } from "../../../lib/format";

interface Analytics {
  invoiceCount: number;
  depositCount: number;
  confirmedPrincipalRaw: string;
  refundedRaw: string;
  pendingLiabilityRaw: string;
  undecidedDepositsRaw: string;
  perChain: {
    chainId: number;
    name: string;
    confirmedPrincipalRaw: string;
    refundedRaw: string;
    pendingLiabilityRaw: string;
  }[];
  timing: {
    method: string;
    sampleSize: number;
    excludedMissing: number;
    p50Seconds: number | null;
    p95Seconds: number | null;
    note: string | null;
  };
  observedFees: { currency: string; totalRaw: string; samples: number }[];
  feesNote: string | null;
}

export default function AnalyticsPage() {
  const { workspace } = useSession();
  const wid = workspace!.id;
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [chain, setChain] = useState("");
  const qs = new URLSearchParams();
  if (from) qs.set("from", `${from}T00:00:00Z`);
  if (to) qs.set("to", `${to}T23:59:59Z`);
  if (chain) qs.set("chain", chain);
  const q = useGet<Analytics>(
    ["analytics-page", wid, from, to, chain],
    `/workspaces/${wid}/analytics?${qs}`,
    { refetchMs: 20_000 },
  );
  const a = q.data?.data;
  return (
    <>
      <PageTitle title="Analytics" />
      <PageHeader
        title="Analytics"
        description="Computed from confirmed transfers. Sample sizes are shown so small samples are not mistaken for trends."
      />
      <Card>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="From (UTC)">
            {(p) => (
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} {...p} />
            )}
          </Field>
          <Field label="To (UTC)">
            {(p) => <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} {...p} />}
          </Field>
          <Field label="Network">
            {(p) => (
              <Select value={chain} onChange={(e) => setChain(e.target.value)} {...p}>
                <option value="">All networks</option>
                {PAYMENT_CHAINS.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
      </Card>
      {q.isError ? (
        <ErrorBlock
          message="Live status is delayed."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading || !a ? (
        <LoadingBlock label="Loading analytics" />
      ) : (
        <>
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat k="Confirmed collected" v={usdc(a.confirmedPrincipalRaw)} />
            <Stat k="Refunded" v={usdc(a.refundedRaw)} />
            <Stat k="Pending liability" v={usdc(a.pendingLiabilityRaw)} />
            <Stat k="Registered invoices" v={String(a.invoiceCount)} />
          </dl>
          {BigInt(a.undecidedDepositsRaw) > 0n ? (
            <Banner
              tone="amber"
              title={`${usdc(a.undecidedDepositsRaw)} is in escrow and waiting for Reactive's decision.`}
            />
          ) : null}
          <section aria-labelledby="by-chain">
            <h2 id="by-chain" className="mb-3 text-lg font-semibold">
              By network
            </h2>
            <Table
              caption="Totals by network"
              head={["Network", "Confirmed collected", "Refunded", "Pending liability"]}
            >
              {a.perChain.map((c) => (
                <tr key={c.chainId}>
                  <Td>{c.name}</Td>
                  <Td className="num">{usdc(c.confirmedPrincipalRaw)}</Td>
                  <Td className="num">{usdc(c.refundedRaw)}</Td>
                  <Td className="num">{usdc(c.pendingLiabilityRaw)}</Td>
                </tr>
              ))}
            </Table>
          </section>
          <Card>
            <h2 className="text-lg font-semibold">Time to transfer</h2>
            <dl className="mt-3 grid gap-4 sm:grid-cols-3">
              <Stat k="Median (p50)" v={secondsLabel(a.timing.p50Seconds)} />
              <Stat k="95th percentile" v={secondsLabel(a.timing.p95Seconds)} />
              <Stat
                k="Sample size"
                v={`${a.timing.sampleSize} completed${a.timing.excludedMissing ? `, ${a.timing.excludedMissing} excluded` : ""}`}
              />
            </dl>
            {a.timing.note ? <p className="mt-3 font-medium text-amber">{a.timing.note}</p> : null}
            <p className="mt-3 text-sm text-ink-3">{a.timing.method}</p>
          </Card>
          <Card>
            <h2 className="text-lg font-semibold">Observed network fees</h2>
            {a.observedFees.length === 0 ? (
              <p className="mt-2 text-ink-2">{a.feesNote}</p>
            ) : (
              <>
                <ul className="mt-2 space-y-1">
                  {a.observedFees.map((f) => (
                    <li key={f.currency} className="num">
                      {f.totalRaw} base units of {f.currency} across {f.samples} samples
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-sm text-ink-3">{a.feesNote}</p>
              </>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="rounded-[10px] border border-line bg-surface p-4">
      <dt className="text-sm text-ink-2">{k}</dt>
      <dd className="mt-1 text-xl font-semibold num">{v}</dd>
    </div>
  );
}
