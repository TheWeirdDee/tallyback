"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import {
  Banner,
  Card,
  ChainBadge,
  ErrorBlock,
  HashText,
  LoadingBlock,
  PageHeader,
  StatusBadge,
} from "../../../../components/ui";
import { PageTitle } from "../../../../components/app-shell";
import { RetryOperationButton } from "../../../../components/retry-button";
import { useSession } from "../../../../lib/session";
import { useGet, type DepositRow } from "../../../../lib/queries";
import { usdc, utc } from "../../../../lib/format";
import { LASNA_ID } from "@tallyback/shared";

interface Detail {
  deposit: DepositRow;
  operations: {
    opId: string;
    kind: string;
    state: string;
    attempts: number;
    destinationChainId: number;
    destinationTx: { hash: string; explorerUrl: string } | null;
    appliedAmountRaw: string | null;
    appliedRecipient: string | null;
    requests: { attempt: number; status: string; requestTx: { hash: string } }[];
    retryEligible: boolean;
  }[];
}

export default function PaymentDetail() {
  const { id } = useParams<{ id: string }>();
  const { workspace } = useSession();
  const wid = workspace!.id;
  const q = useGet<Detail>(["payment", wid, id], `/workspaces/${wid}/payments/${id}`, {
    refetchMs: 4000,
  });
  if (q.isError)
    return (
      <ErrorBlock
        message={
          q.error.status === 404
            ? "We could not find this deposit in your workspace."
            : "We could not load this deposit."
        }
        requestId={q.error.requestId}
        onRetry={() => void q.refetch()}
      />
    );
  if (q.isLoading || !q.data) return <LoadingBlock label="Loading deposit" />;
  const { deposit: d, operations } = q.data.data;
  const failed = operations.some((o) => o.retryEligible);

  return (
    <>
      <PageTitle title="Deposit" />
      <PageHeader
        title={`Deposit of ${d.receivedFormatted}`}
        description={
          <>
            For invoice{" "}
            <Link
              className="font-medium text-green underline underline-offset-4"
              href={d.invoiceUuid ? `/app/invoices/${d.invoiceUuid}` : "/app/invoices"}
            >
              {d.invoiceReference ?? "unknown"}
            </Link>
          </>
        }
      />
      {failed ? (
        <Banner
          tone="red"
          live="assertive"
          title="The decision is recorded, but delivery did not complete. Funds remain in escrow. View recovery options."
        >
          Reactive made its decision and cannot change it. The recorded action can be requested
          again. It will never pay twice.
        </Banner>
      ) : null}
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge status={d.status} />
          <ChainBadge chainId={d.chainId} />
        </div>
        <dl className="mt-4 grid gap-x-8 gap-y-4 sm:grid-cols-2">
          <Item k="Sender and refund address">
            <HashText value={d.payer} chainId={d.chainId} kind="address" />
          </Item>
          <Item k="Deposited (origin chain time)">{utc(d.depositedAt)}</Item>
          <Item k="Deposit transaction">
            <HashText value={d.sourceTx.hash} chainId={d.chainId} />
          </Item>
          <Item k="Reactive decision">
            {d.decision === "NONE"
              ? "Waiting for Reactive to decide"
              : d.decision === "ACCEPT"
                ? "Accepted: this deposit settles the invoice"
                : `Refund: ${d.reason}`}
          </Item>
          {d.decisionTx ? (
            <Item k="Decision transaction">
              <HashText value={d.decisionTx.hash} chainId={LASNA_ID} />
            </Item>
          ) : null}
          <Item k="To merchant">
            <span className="num">{usdc(d.releaseAmountRaw)}</span> authorized,{" "}
            <span className="num">{usdc(d.releasedConfirmedRaw)}</span> confirmed
          </Item>
          <Item k="Back to sender">
            <span className="num">{usdc(d.refundAmountRaw)}</span> authorized,{" "}
            <span className="num">{usdc(d.refundedConfirmedRaw)}</span> confirmed
          </Item>
        </dl>
        <p className="mt-4 text-sm text-ink-3">
          Amounts and destinations are fixed by the recorded decision. Nothing on this page can
          redirect funds.
        </p>
      </Card>

      <section aria-labelledby="ops">
        <h2 id="ops" className="mb-3 text-lg font-semibold">
          Operations
        </h2>
        {operations.length === 0 ? (
          <p className="text-ink-2">Reactive has not created any operation for this deposit yet.</p>
        ) : (
          <ul className="space-y-4">
            {operations.map((o) => (
              <li key={o.opId}>
                <Card>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-semibold">{o.kind}</h3>
                    <StatusBadge
                      status={
                        o.state === "Acked"
                          ? "SETTLED"
                          : o.state === "NeedsAttention"
                            ? "FAILED"
                            : "PENDING"
                      }
                    />
                  </div>
                  <dl className="mt-3 space-y-2 text-[15px]">
                    <Item k="Operation ID">
                      <HashText value={o.opId} kind="plain" />
                    </Item>
                    <Item k="Requests by Reactive">
                      {o.attempts} {o.attempts === 1 ? "attempt" : "attempts"}
                      {o.requests.length ? "" : ""}
                    </Item>
                    <Item k="Applied on the destination network">
                      {o.destinationTx ? (
                        <HashText value={o.destinationTx.hash} chainId={o.destinationChainId} />
                      ) : (
                        "Not applied yet"
                      )}
                    </Item>
                    {o.appliedAmountRaw ? (
                      <Item k="Amount moved">
                        <span className="num">{usdc(o.appliedAmountRaw)}</span> to{" "}
                        <span className="mono break-hash">{o.appliedRecipient}</span>
                      </Item>
                    ) : null}
                  </dl>
                  {o.retryEligible ? (
                    <div className="mt-4">
                      <RetryOperationButton opId={o.opId} />
                    </div>
                  ) : null}
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function Item({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-ink-3">{k}</dt>
      <dd className="mt-0.5 break-hash">{children}</dd>
    </div>
  );
}
