"use client";

import { useState } from "react";
import {
  Button,
  Card,
  ChainBadge,
  EmptyState,
  ErrorBlock,
  Field,
  HashText,
  LoadingBlock,
  PageHeader,
  Select,
  StatusBadge,
  Table,
  Td,
} from "../../../components/ui";
import { PageTitle } from "../../../components/app-shell";
import { RetryOperationButton } from "../../../components/retry-button";
import { useSession } from "../../../lib/session";
import { flatten, usePaged, type RefundRow } from "../../../lib/queries";
import Link from "next/link";

export default function RefundsPage() {
  const { workspace } = useSession();
  const wid = workspace!.id;
  const [status, setStatus] = useState("");
  const q = usePaged<RefundRow>(["refunds", wid], `/workspaces/${wid}/refunds`, {
    status: status || undefined,
  });
  const rows = flatten(q.data);
  return (
    <>
      <PageTitle title="Refunds" />
      <PageHeader
        title="Refunds"
        description="Returns of duplicate, partial and excess deposits. Every refund goes back to the wallet that sent the deposit, on the same network."
        actions={
          <a
            className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-4 text-[15px] font-medium hover:bg-sunken"
            href={`/api/v1/workspaces/${wid}/export?type=refunds`}
          >
            Export CSV
          </a>
        }
      />
      <Card>
        <div className="max-w-xs">
          <Field label="Status">
            {(p) => (
              <Select value={status} onChange={(e) => setStatus(e.target.value)} {...p}>
                <option value="">All</option>
                <option value="PENDING">Pending</option>
                <option value="RETURNED">Returned</option>
                <option value="FAILED">Needs attention</option>
              </Select>
            )}
          </Field>
        </div>
      </Card>
      {q.isError ? (
        <ErrorBlock
          message="We could not load refunds."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading ? (
        <LoadingBlock label="Loading refunds" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No refunds recorded."
          body="Duplicate and excess deposits are returned automatically when settlement permits."
        />
      ) : (
        <>
          <Table
            caption="Refunds"
            head={["Amount", "Kind", "Network", "Status", "Invoice", "Transaction"]}
          >
            {rows.map((r) => (
              <tr key={r.opId}>
                <Td className="num whitespace-nowrap font-medium">{r.amountFormatted}</Td>
                <Td>
                  {r.kind === "EXCESS_OF_WINNER"
                    ? "Excess of the paying deposit"
                    : `Not accepted: ${r.reason}`}
                </Td>
                <Td>
                  <ChainBadge chainId={r.chainId} />
                </Td>
                <Td>
                  <StatusBadge status={r.status} />
                  {r.retryEligible ? (
                    <div className="mt-2">
                      <RetryOperationButton opId={r.opId} />
                    </div>
                  ) : null}
                </Td>
                <Td>
                  {r.invoiceReference ? (
                    <Link
                      className="hover:underline break-hash"
                      href={`/app/payments/${r.depositId}`}
                    >
                      {r.invoiceReference}
                    </Link>
                  ) : (
                    "Unknown"
                  )}
                </Td>
                <Td>
                  {r.refundTx ? (
                    <HashText value={r.refundTx.hash} chainId={r.chainId} />
                  ) : (
                    <span className="text-ink-3">Not returned yet</span>
                  )}
                </Td>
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
