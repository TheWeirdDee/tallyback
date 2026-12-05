"use client";

import { useState } from "react";
import {
  LinkButton,
  Card,
  EmptyState,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Select,
  StatusBadge,
} from "../../components/ui";
import { PageTitle } from "../../components/app-shell";
import { useSession } from "../../lib/session";
import { flatten, useGet, usePaged, type DepositRow, type InvoiceRow } from "../../lib/queries";
import { PAYMENT_CHAINS } from "@tallyback/shared";
import { usdc, utc } from "../../lib/format";
import Link from "next/link";

interface Analytics {
  invoiceCount: number;
  depositCount: number;
  confirmedPrincipalRaw: string;
  refundedRaw: string;
  pendingLiabilityRaw: string;
}

const toIso = (d: string, end = false) =>
  d ? `${d}T${end ? "23:59:59" : "00:00:00"}Z` : undefined;

export default function Overview() {
  const { workspace } = useSession();
  const wid = workspace!.id;
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [chain, setChain] = useState("");

  const qs = new URLSearchParams();
  if (from) qs.set("from", toIso(from)!);
  if (to) qs.set("to", toIso(to, true)!);
  if (chain) qs.set("chain", chain);
  const analytics = useGet<Analytics>(
    ["analytics", wid, from, to, chain],
    `/workspaces/${wid}/analytics?${qs}`,
    { refetchMs: 15_000 },
  );
  const open = useGet<InvoiceRow[]>(
    ["open-invoices", wid],
    `/workspaces/${wid}/invoices?status=OPEN&limit=100`,
    { refetchMs: 15_000 },
  );
  const recent = usePaged<DepositRow>(["recent-deposits", wid], `/workspaces/${wid}/payments`, {});
  const invoices = usePaged<InvoiceRow>(
    ["recent-invoices", wid],
    `/workspaces/${wid}/invoices`,
    {},
  );

  const a = analytics.data?.data;
  const nothingYet = invoices.isSuccess && flatten(invoices.data).length === 0;

  return (
    <>
      <PageTitle title="Overview" />
      <PageHeader
        title="Overview"
        description="Payments to your invoices, from confirmed on-chain transfers. Your wallet balance is not shown here; check it in your wallet. A requested callback is never counted as paid."
        actions={<LinkButton href="/app/invoices/new">Create invoice</LinkButton>}
      />

      <Card>
        <h2 className="text-base font-semibold">Filters</h2>
        <div className="mt-3 grid gap-4 sm:grid-cols-3">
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

      {analytics.isError ? (
        <ErrorBlock
          message="Live status is delayed."
          requestId={analytics.error.requestId}
          onRetry={() => void analytics.refetch()}
        />
      ) : analytics.isLoading ? (
        <LoadingBlock label="Loading totals" />
      ) : (
        <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Stat
            label="Confirmed collected"
            value={usdc(a?.confirmedPrincipalRaw ?? "0")}
            hint="Released to merchant wallets"
          />
          <Stat
            label="Pending in escrow"
            value={usdc(a?.pendingLiabilityRaw ?? "0")}
            hint="Held until Reactive decides and delivers"
          />
          <Stat
            label="Refunded"
            value={usdc(a?.refundedRaw ?? "0")}
            hint="Returned to the wallets that sent it"
          />
          <Stat
            label="Open invoices"
            value={String(open.data?.data.length ?? 0)}
            hint="Accepting payment now"
          />
        </dl>
      )}

      {nothingYet ? (
        <EmptyState
          title="No invoices yet."
          body="Create a USDC invoice and share one payment link."
          action={<LinkButton href="/app/invoices/new">Create invoice</LinkButton>}
        />
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          <Card>
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Recent invoices</h2>
              <Link
                href="/app/invoices"
                className="text-sm font-medium text-green underline underline-offset-4"
              >
                All invoices
              </Link>
            </div>
            <ul className="mt-3 divide-y divide-line">
              {flatten(invoices.data)
                .slice(0, 5)
                .map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                    <Link
                      href={`/app/invoices/${i.id}`}
                      className="min-w-0 font-medium hover:underline"
                    >
                      <span className="break-hash">{i.reference}</span>
                    </Link>
                    <span className="flex items-center gap-3 text-sm">
                      <span className="num">{i.amountFormatted}</span>
                      <StatusBadge status={i.status} />
                    </span>
                  </li>
                ))}
            </ul>
          </Card>
          <Card>
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Recent activity</h2>
              <Link
                href="/app/payments"
                className="text-sm font-medium text-green underline underline-offset-4"
              >
                All payments
              </Link>
            </div>
            {flatten(recent.data).length === 0 ? (
              <p className="mt-3 text-ink-2">
                No deposits received. Payments will appear here when a supported escrow receives
                them.
              </p>
            ) : (
              <ul className="mt-3 divide-y divide-line">
                {flatten(recent.data)
                  .slice(0, 5)
                  .map((d) => (
                    <li key={d.depositId} className="py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Link
                          href={`/app/payments/${d.depositId}`}
                          className="font-medium hover:underline num"
                        >
                          {d.receivedFormatted}
                        </Link>
                        <StatusBadge status={d.status} />
                      </div>
                      <p className="text-sm text-ink-3">
                        {d.chainName} · {utc(d.depositedAt)}
                      </p>
                    </li>
                  ))}
              </ul>
            )}
          </Card>
        </div>
      )}
    </>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint: string }) {
  return (
    <div className="rounded-[10px] border border-line bg-surface p-4">
      <dt className="text-sm text-ink-2">{label}</dt>
      <dd className="mt-1">
        <span className="block text-2xl font-semibold num">{value}</span>
        <span className="mt-1 block text-[13px] text-ink-3">{hint}</span>
      </dd>
    </div>
  );
}
