"use client";

import Link from "next/link";
import { useState } from "react";
import { PAYMENT_CHAINS } from "@tallyback/shared";
import {
  Button,
  Card,
  ChainBadge,
  EmptyState,
  ErrorBlock,
  Field,
  LoadingBlock,
  PageHeader,
  Select,
  StatusBadge,
  Table,
  Td,
} from "../../../components/ui";
import { PageTitle } from "../../../components/app-shell";
import { useSession } from "../../../lib/session";
import { flatten, usePaged, type DepositRow } from "../../../lib/queries";
import { utc } from "../../../lib/format";

const STATUSES = [
  "ESCROWED",
  "ACCEPTED_SETTLING",
  "SETTLED",
  "SETTLED_EXCESS_PENDING",
  "REFUND_AUTHORIZED",
  "REFUNDED",
  "DELIVERY_FAILED",
];

export default function PaymentsPage() {
  const { workspace } = useSession();
  const wid = workspace!.id;
  const [status, setStatus] = useState("");
  const [chain, setChain] = useState("");
  const q = usePaged<DepositRow>(["payments", wid], `/workspaces/${wid}/payments`, {
    status: status || undefined,
    chain: chain || undefined,
  });
  const rows = flatten(q.data);
  return (
    <>
      <PageTitle title="Payments" />
      <PageHeader
        title="Payments"
        description="Every deposit, with Reactive's decision and the transfers that followed."
        actions={
          <a
            className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-4 text-[15px] font-medium hover:bg-sunken"
            href={`/api/v1/workspaces/${wid}/export?type=payments`}
          >
            Export CSV
          </a>
        }
      />
      <Card>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Status">
            {(p) => (
              <Select value={status} onChange={(e) => setStatus(e.target.value)} {...p}>
                <option value="">All statuses</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s
                      .replace(/_/g, " ")
                      .toLowerCase()
                      .replace(/^./, (c) => c.toUpperCase())}
                  </option>
                ))}
              </Select>
            )}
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
          message="We could not load payments."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading ? (
        <LoadingBlock label="Loading payments" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No deposits received."
          body="Payments will appear here when a supported escrow receives them."
        />
      ) : (
        <>
          <Table
            caption="Deposits"
            head={["Amount", "Invoice", "Network", "Status", "Outcome", "Deposited"]}
          >
            {rows.map((d) => (
              <tr key={d.depositId}>
                <Td>
                  <Link
                    className="font-medium text-green underline underline-offset-4 num whitespace-nowrap"
                    href={`/app/payments/${d.depositId}`}
                  >
                    {d.receivedFormatted}
                  </Link>
                </Td>
                <Td>
                  {d.invoiceUuid ? (
                    <Link
                      className="hover:underline break-hash"
                      href={`/app/invoices/${d.invoiceUuid}`}
                    >
                      {d.invoiceReference}
                    </Link>
                  ) : (
                    "Unknown"
                  )}
                </Td>
                <Td>
                  <ChainBadge chainId={d.chainId} />
                </Td>
                <Td>
                  <StatusBadge status={d.status} />
                </Td>
                <Td>
                  {d.decision === "NONE"
                    ? "Waiting for Reactive to decide"
                    : d.winner
                      ? "Settled the invoice"
                      : d.reason}
                </Td>
                <Td className="whitespace-nowrap text-sm">{utc(d.depositedAt)}</Td>
              </tr>
            ))}
          </Table>
          {q.hasNextPage ? (
            <div className="flex justify-center">
              <Button
                variant="secondary"
                loading={q.isFetchingNextPage}
                onClick={() => void q.fetchNextPage()}
              >
                Load more
              </Button>
            </div>
          ) : null}
        </>
      )}
    </>
  );
}
