"use client";

import Link from "next/link";
import { LASNA_ID } from "@tallyback/shared";
import {
  Banner,
  Button,
  Card,
  ErrorBlock,
  HashText,
  LoadingBlock,
  TestnetChip,
} from "../../../../../components/ui";
import { depositMessage, type PublicDeposit } from "../../../../../components/deposit-status";
import { useGet } from "../../../../../lib/queries";
import { usdc, utc } from "../../../../../lib/format";

interface PublicInvoiceLite {
  reference: string;
  title: string;
  merchantDisplayName: string | null;
  amountRaw: string;
  chainOptions: { chainId: number; name: string; recipient: string }[];
}

export function Receipt({ publicId, depositId }: { publicId: string; depositId: string }) {
  const d = useGet<PublicDeposit>(
    ["pub-deposit", publicId, depositId],
    `/public/invoices/${publicId}/deposits/${depositId}`,
    { refetchMs: 5000 },
  );
  const inv = useGet<PublicInvoiceLite>(
    ["pub-invoice-lite", publicId],
    `/public/invoices/${publicId}`,
  );
  if (d.isError && !d.data) {
    return d.error.status === 404 ? (
      <Banner tone="amber" title="We could not find this deposit.">
        Check the link, or return to the{" "}
        <Link
          className="font-medium text-green underline underline-offset-4"
          href={`/pay/${publicId}`}
        >
          invoice page
        </Link>
        .
      </Banner>
    ) : (
      <ErrorBlock
        message="Live status is delayed. View the contract for the latest state."
        requestId={d.error.requestId}
        onRetry={() => void d.refetch()}
      />
    );
  }
  if (!d.data || !inv.data) return <LoadingBlock label="Loading receipt" />;
  const x = d.data.data;
  const i = inv.data.data;
  const m = depositMessage(x);
  const final = x.status === "SETTLED" || x.status === "REFUNDED";
  const recipient = i.chainOptions.find((o) => o.chainId === x.chainId)?.recipient;
  const pdf = `/api/v1/public/invoices/${publicId}/deposits/${depositId}/receipt`;

  return (
    <article className="space-y-6" aria-labelledby="receipt-h">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <TestnetChip />
          <h1 id="receipt-h" className="mt-3 text-3xl font-semibold tracking-tight">
            Receipt for invoice {i.reference}
          </h1>
          <p className="mt-1 text-ink-2">
            {i.title}
            {i.merchantDisplayName ? ` from ${i.merchantDisplayName}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2 print:hidden">
          <a
            className="inline-flex min-h-11 items-center rounded-lg bg-green px-4 text-[15px] font-medium text-white hover:brightness-110"
            href={pdf}
            download
          >
            Download PDF
          </a>
          <Button variant="secondary" onClick={() => window.print()}>
            Print
          </Button>
        </div>
      </header>
      <Banner
        tone={final ? m.tone : "amber"}
        live="off"
        title={final ? m.text : `Pending. ${m.text}`}
      >
        {final
          ? null
          : "Funds have not reached their final destination yet. This receipt updates until they do."}
      </Banner>
      <Card>
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
          <Item k="Amount due">
            <span className="num">{usdc(i.amountRaw)}</span>
          </Item>
          <Item k="Your deposit">
            <span className="num">{x.amountFormatted}</span> on {x.chainName}
          </Item>
          <Item k="Reactive decision">
            {x.decision === "NONE"
              ? "Not decided yet"
              : x.decision === "ACCEPT"
                ? "Accepted"
                : "Refund"}
            . {x.decision === "NONE" ? "" : x.reasonLabel}
          </Item>
          <Item k="Released to merchant (confirmed)">
            <span className="num">{usdc(x.releasedConfirmedRaw)}</span>
          </Item>
          <Item k="Returned to sender (confirmed)">
            <span className="num">{usdc(x.refundedConfirmedRaw)}</span>
          </Item>
          <Item k="Remaining in escrow">
            <span className="num">{usdc(x.remainingEscrowRaw)}</span>
          </Item>
          <Item k="Sender and refund address">
            <HashText value={x.payer} chainId={x.chainId} kind="address" />
          </Item>
          {recipient ? (
            <Item k={`Merchant receiving wallet on ${x.chainName}`}>
              <HashText value={recipient} chainId={x.chainId} kind="address" />
            </Item>
          ) : null}
          <Item k="Deposit time (origin chain, UTC)">{utc(x.depositedAt)}</Item>
          <Item k="Deposit id">
            <HashText value={x.depositId} kind="plain" />
          </Item>
        </dl>
      </Card>
      <Card>
        <h2 className="text-lg font-semibold">Transactions</h2>
        <dl className="mt-3 space-y-3">
          <Item k={`Deposit on ${x.chainName}`}>
            <HashText value={x.sourceTx.hash} chainId={x.chainId} />
          </Item>
          {x.decisionTx ? (
            <Item k="Decision on Reactive Lasna">
              <HashText value={x.decisionTx.hash} chainId={LASNA_ID} />
            </Item>
          ) : null}
          {x.releaseTx ? (
            <Item k={`Release to merchant on ${x.chainName}`}>
              <HashText value={x.releaseTx.hash} chainId={x.chainId} />
            </Item>
          ) : null}
          {x.refundTx ? (
            <Item k={`Refund to sender on ${x.chainName}`}>
              <HashText value={x.refundTx.hash} chainId={x.chainId} />
            </Item>
          ) : null}
        </dl>
      </Card>
      <p className="text-sm text-ink-2">
        Generated from on-chain records as of {utc(x.asOf)}. No guarantee is made beyond those
        records. Testnet only: these tokens have no monetary value, and network fees are not
        refunded.
      </p>
      <p className="print:hidden">
        <Link
          className="font-medium text-green underline underline-offset-4"
          href={`/pay/${publicId}`}
        >
          Back to the invoice
        </Link>
      </p>
    </article>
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
