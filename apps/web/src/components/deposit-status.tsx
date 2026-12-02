"use client";

import Link from "next/link";
import { Banner, Card, ErrorBlock, HashText, LiveRegion, LoadingBlock, StatusBadge } from "./ui";
import { LinkButton } from "./ui";
import { useGet } from "../lib/queries";
import { usdc, utc, relative } from "../lib/format";
import { LASNA_ID } from "@tallyback/shared";

export interface PublicDeposit {
  depositId: string;
  chainId: number;
  chainName: string;
  payer: string;
  amountRaw: string;
  amountFormatted: string;
  depositedAt: string;
  status: string;
  decision: "NONE" | "ACCEPT" | "REFUND";
  reason: string;
  reasonLabel: string;
  releaseAmountRaw: string;
  refundAmountRaw: string;
  releasedConfirmedRaw: string;
  refundedConfirmedRaw: string;
  remainingEscrowRaw: string;
  sourceTx: { hash: string; explorerUrl: string };
  decisionTx: { hash: string; explorerUrl: string } | null;
  releaseTx: { hash: string; explorerUrl: string } | null;
  refundTx: { hash: string; explorerUrl: string } | null;
  invoiceStatus: string;
  asOf: string;
}

const TERMINAL = new Set(["SETTLED", "REFUNDED"]);

/** The one message that describes where a deposit is, in the product's exact copy. */
export function depositMessage(d: PublicDeposit): {
  tone: "neutral" | "green" | "amber" | "red";
  text: string;
  step: number;
} {
  const net = d.chainName;
  switch (d.status) {
    case "ESCROWED":
      return {
        tone: "neutral",
        text: "Deposit received in escrow. Waiting for Reactive to decide.",
        step: 1,
      };
    case "ACCEPTED_SETTLING":
      return {
        tone: "neutral",
        text: "Payment accepted by the coordinator. Waiting for funds to reach the merchant.",
        step: 2,
      };
    case "SETTLED":
      return {
        tone: "green",
        text: `Payment settled. ${usdc(d.releasedConfirmedRaw)} reached the merchant on ${net}.`,
        step: 4,
      };
    case "SETTLED_EXCESS_PENDING":
      return {
        tone: "amber",
        text: `Invoice paid. Your excess ${usdc(d.refundAmountRaw)} is awaiting return.`,
        step: 3,
      };
    case "REFUND_AUTHORIZED":
      return {
        tone: "amber",
        text: "Refund authorized. Waiting for funds to return to your wallet.",
        step: 3,
      };
    case "REFUNDED":
      return {
        tone: "green",
        text: `${usdc(d.refundedConfirmedRaw)} returned to your original wallet on ${net}.`,
        step: 4,
      };
    case "DELIVERY_FAILED":
      return {
        tone: "red",
        text: "The decision is recorded, but delivery did not complete. Funds remain in escrow. View recovery options.",
        step: 3,
      };
    default:
      return {
        tone: "amber",
        text: "We cannot verify the current payment status. Do not pay again until you check the transaction.",
        step: 1,
      };
  }
}

const STEPS = ["Deposit submitted", "Received in escrow", "Decided by Reactive", "Funds delivered"];

export function DepositStatusCard({
  publicId,
  depositId,
  heading = "Your deposit",
}: {
  publicId: string;
  depositId: string;
  heading?: string;
}) {
  const q = useGet<PublicDeposit>(
    ["pub-deposit", publicId, depositId],
    `/public/invoices/${publicId}/deposits/${depositId}`,
    { refetchMs: 3000 },
  );
  if (q.isError && !q.data) {
    return q.error.status === 404 ? (
      <Banner tone="amber" title="We cannot find this deposit yet.">
        It may still be waiting to be indexed. Check the transaction in your wallet or on the block
        explorer before trying again.
      </Banner>
    ) : (
      <ErrorBlock
        message="Live status is delayed. View the contract for the latest state."
        requestId={q.error.requestId}
        onRetry={() => void q.refetch()}
      />
    );
  }
  if (!q.data) return <LoadingBlock label="Loading deposit status" />;
  const d = q.data.data;
  const m = depositMessage(d);
  const stale = q.isError;
  return (
    <Card as="article">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{heading}</h2>
        <StatusBadge status={d.status} />
      </div>
      <Banner tone={m.tone} live="off">
        {m.text}
      </Banner>
      <LiveRegion message={m.text} />
      {d.status === "ESCROWED" ||
      d.status === "ACCEPTED_SETTLING" ||
      d.status === "REFUND_AUTHORIZED" ? (
        <p className="mt-2 text-sm text-ink-2">
          This page updates on its own. Nothing here moves funds: the settlement coordinator
          decides, and the contracts carry it out.
        </p>
      ) : null}
      {d.status === "DELIVERY_FAILED" ? (
        <p className="mt-2 text-sm">
          <Link
            className="font-medium text-green underline underline-offset-4"
            href="/docs#recovery"
          >
            Read how recovery works
          </Link>
        </p>
      ) : null}
      <ol className="mt-4 grid gap-2 sm:grid-cols-4" aria-label="Progress">
        {STEPS.map((s, i) => {
          const state = i < m.step ? "done" : i === m.step ? "current" : "todo";
          return (
            <li
              key={s}
              aria-current={state === "current" ? "step" : undefined}
              className="rounded-lg border border-line px-3 py-2 text-sm"
            >
              <span className="font-medium">{s}</span>
              <span className="block text-ink-3">
                {state === "done" ? "Done" : state === "current" ? "In progress" : "Not yet"}
              </span>
            </li>
          );
        })}
      </ol>
      <dl className="mt-4 grid gap-x-8 gap-y-3 text-[15px] sm:grid-cols-2">
        <Item k="Deposit">
          {d.amountFormatted} on {d.chainName}
        </Item>
        <Item k="Time of deposit">{utc(d.depositedAt)}</Item>
        <Item k="Sender and refund address">
          <HashText value={d.payer} chainId={d.chainId} kind="address" />
        </Item>
        <Item k="Reactive decision">
          {d.decision === "NONE" ? "Not decided yet" : d.reasonLabel}
        </Item>
        <Item k="Deposit transaction">
          <HashText value={d.sourceTx.hash} chainId={d.chainId} />
        </Item>
        {d.decisionTx ? (
          <Item k="Decision transaction (Reactive Lasna)">
            <HashText value={d.decisionTx.hash} chainId={LASNA_ID} />
          </Item>
        ) : null}
        {d.releaseTx ? (
          <Item k="Release transaction">
            <HashText value={d.releaseTx.hash} chainId={d.chainId} />
          </Item>
        ) : null}
        {d.refundTx ? (
          <Item k="Refund transaction">
            <HashText value={d.refundTx.hash} chainId={d.chainId} />
          </Item>
        ) : null}
      </dl>
      {stale ? (
        <p role="status" className="mt-3 text-sm font-medium text-amber">
          Live status is delayed. Last checked {relative(d.asOf)}. View the contract for the latest
          state.
        </p>
      ) : (
        <p className="mt-3 text-sm text-ink-3">Last verified {utc(d.asOf)}.</p>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <LinkButton href={`/pay/${publicId}/receipt/${d.depositId}`}>
          {TERMINAL.has(d.status) ? "Download receipt" : "View receipt"}
        </LinkButton>
        {d.refundTx ? (
          <LinkButton variant="secondary" href={d.refundTx.explorerUrl} external>
            View refund transaction
          </LinkButton>
        ) : null}
      </div>
    </Card>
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
