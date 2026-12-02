"use client";

import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { useState } from "react";
import { LASNA_ID, PAYMENT_CHAINS, chainLabel } from "@tallyback/shared";
import {
  Amount,
  Banner,
  Button,
  Card,
  ChainBadge,
  CopyButton,
  Dialog,
  EmptyState,
  ErrorBlock,
  HashText,
  LoadingBlock,
  PageHeader,
  StatusBadge,
  Table,
  Td,
} from "../../../../components/ui";
import { PageTitle } from "../../../../components/app-shell";
import { SwitchNetwork } from "../../../../components/wallet";
import { api, ApiError } from "../../../../lib/api";
import { useSession } from "../../../../lib/session";
import {
  flatten,
  useGet,
  usePaged,
  type DepositRow,
  type InvoiceRow,
  type TimelineItem,
} from "../../../../lib/queries";
import { usdc, utc } from "../../../../lib/format";
import { describeWalletError, useWalletTx, type PreparedTx } from "../../../../lib/wallet-tx";
import { useQueryClient } from "@tanstack/react-query";

export default function InvoiceDetail() {
  const { id } = useParams<{ id: string }>();
  const registered = useSearchParams().get("registered") === "1";
  const { workspace } = useSession();
  const wid = workspace!.id;
  const qc = useQueryClient();
  const sendTx = useWalletTx();

  const q = useGet<InvoiceRow>(["invoice", wid, id], `/workspaces/${wid}/invoices/${id}`, {
    refetchMs: 3000,
  });
  const timeline = useGet<TimelineItem[]>(
    ["timeline", wid, id],
    `/workspaces/${wid}/invoices/${id}/timeline`,
    { refetchMs: 5000 },
  );
  const deposits = usePaged<DepositRow>(
    ["inv-deposits", wid, id],
    q.data?.data.invoiceId ? `/workspaces/${wid}/payments` : null,
    { invoice: q.data?.data.invoiceId ?? undefined },
  );

  const [cancelOpen, setCancelOpen] = useState(false);
  const [msg, setMsg] = useState<{ tone: "green" | "amber" | "red"; text: string } | null>(null);
  const [busy, setBusy] = useState<null | "register" | "cancel">(null);

  if (q.isError)
    return (
      <ErrorBlock
        message={
          q.error.status === 404
            ? "We could not find this invoice in your workspace."
            : "We could not load this invoice."
        }
        requestId={q.error.requestId}
        onRetry={() => void q.refetch()}
      />
    );
  if (q.isLoading || !q.data) return <LoadingBlock label="Loading invoice" />;
  const inv = q.data.data;
  const link = typeof window === "undefined" ? "" : `${window.location.origin}${inv.publicUrlPath}`;
  const cancellable =
    inv.lifecycle === "REGISTERED" && (inv.status === "OPEN" || inv.status === "ACTIVATING");

  async function registerDraft() {
    setBusy("register");
    setMsg(null);
    try {
      const r = await api<{ registrationTransaction: PreparedTx | null }>(
        "PATCH",
        `/workspaces/${wid}/invoices/${inv.id}`,
        { body: {} },
      );
      if (!r.data.registrationTransaction) throw new Error("Already registered");
      const sent = await sendTx(r.data.registrationTransaction, async (hash) => {
        await api("POST", `/workspaces/${wid}/invoices/${inv.id}/registration`, {
          body: { txHash: hash },
        }).catch(() => undefined);
      });
      setMsg(
        sent.status === "success"
          ? { tone: "amber", text: "Waiting for registration on Reactive Lasna." }
          : { tone: "red", text: "The registration transaction failed. No invoice was activated." },
      );
      await qc.invalidateQueries({ queryKey: ["invoice", wid, id] });
    } catch (e) {
      setMsg({
        tone: "red",
        text: e instanceof ApiError ? e.body.message : describeWalletError(e, LASNA_ID).message,
      });
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    setBusy("cancel");
    setMsg(null);
    try {
      const r = await api<{ transaction: PreparedTx; warning: string }>(
        "POST",
        `/workspaces/${wid}/invoices/${inv.id}/cancel-transaction`,
      );
      const sent = await sendTx(r.data.transaction);
      setCancelOpen(false);
      setMsg(
        sent.status === "success"
          ? { tone: "amber", text: "Cancellation submitted. A competing payment may settle first." }
          : { tone: "red", text: "The cancellation was rejected by the contract." },
      );
      await qc.invalidateQueries({ queryKey: ["invoice", wid, id] });
    } catch (e) {
      setCancelOpen(false);
      if (e instanceof ApiError && e.status === 409)
        setMsg({
          tone: "amber",
          text: "The payment was accepted before cancellation. The invoice will settle.",
        });
      else
        setMsg({
          tone: "red",
          text: e instanceof ApiError ? e.body.message : describeWalletError(e, LASNA_ID).message,
        });
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <PageTitle title={`Invoice ${inv.reference}`} />
      <PageHeader
        title={`Invoice ${inv.reference}`}
        description={<span className="break-hash">{inv.title}</span>}
        actions={
          <>
            <a
              className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-4 text-[15px] font-medium hover:bg-sunken"
              href={`/api/v1/workspaces/${wid}/invoices/${inv.id}/document`}
            >
              Download invoice
            </a>
            {cancellable ? (
              <Button variant="secondary" onClick={() => setCancelOpen(true)}>
                Cancel invoice
              </Button>
            ) : null}
          </>
        }
      />
      {msg ? <Banner tone={msg.tone} live="polite" title={msg.text} /> : null}
      {registered && inv.lifecycle === "DRAFT" ? (
        <Banner tone="amber" title="Waiting for registration on Reactive Lasna." />
      ) : null}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <StatusBadge status={inv.status} />
            {inv.projectionAsOf ? (
              <span className="text-sm text-ink-3">Updated {utc(inv.projectionAsOf)}</span>
            ) : null}
          </div>
          <p className="text-2xl font-semibold num">{inv.amountFormatted}</p>
        </div>

        <div className="mt-4">
          {inv.lifecycle === "DRAFT" ? (
            <div className="space-y-3">
              <p className="text-ink-2">
                This invoice is a draft. It cannot be paid until you sign the registration with your
                wallet.
              </p>
              <SwitchNetwork chainId={LASNA_ID}>
                <Button loading={busy === "register"} onClick={() => void registerDraft()}>
                  Sign and register invoice
                </Button>
              </SwitchNetwork>
            </div>
          ) : inv.status === "ACTIVATING" ? (
            <Banner
              tone="amber"
              title="Preparing payment contracts on your selected networks. The link is not ready yet."
            />
          ) : inv.payable ? (
            <div className="space-y-3">
              <Banner tone="green" title="Invoice ready. Share this link to accept USDC." />
              <div className="flex flex-wrap items-center gap-3">
                <span className="mono break-hash rounded-lg border border-line bg-sunken px-3 py-2">
                  {link}
                </span>
                <CopyButton
                  value={link}
                  label="Copy payment link"
                  copiedMessage="Payment link copied."
                />
                <Link
                  href={inv.publicUrlPath}
                  target="_blank"
                  className="text-sm font-medium text-green underline underline-offset-4"
                >
                  Open as a customer
                </Link>
              </div>
            </div>
          ) : inv.status === "SETTLING" ? (
            <Banner
              tone="amber"
              title="Payment accepted. Waiting for funds to reach your wallet."
            />
          ) : inv.status === "PAID" ? (
            <Banner tone="green" title="Paid. The invoice amount reached your receiving wallet." />
          ) : inv.status === "EXPIRED" ? (
            <Banner
              tone="neutral"
              title="This invoice has expired. Create a replacement invoice to be paid."
            />
          ) : inv.status === "CANCELLED" ? (
            <Banner tone="neutral" title="You cancelled this invoice." />
          ) : null}
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <h2 className="text-lg font-semibold">Terms</h2>
          <dl className="mt-3 space-y-3 text-[15px]">
            <KV k="Amount due">
              <Amount value={inv.amountFormatted} strong />
            </KV>
            <KV k="Expires">{utc(inv.expiresAt)}</KV>
            <KV k="Merchant wallet">
              <HashText value={inv.merchant} kind="plain" full />
            </KV>
            {inv.invoiceId ? (
              <KV k="Invoice ID">
                <HashText value={inv.invoiceId} kind="plain" />
              </KV>
            ) : null}
            {inv.termsHash ? (
              <KV k="Terms hash">
                <HashText value={inv.termsHash} kind="plain" />
              </KV>
            ) : null}
            {inv.registrationTx ? (
              <KV k="Registration">
                <HashText value={inv.registrationTx} chainId={LASNA_ID} />
              </KV>
            ) : null}
          </dl>
          {inv.items.length > 0 ? (
            <div className="mt-4">
              <h3 className="text-sm font-medium text-ink-2">Line items</h3>
              <ul className="mt-1 divide-y divide-line text-[15px]">
                {inv.items.map((i) => (
                  <li key={i.ordinal} className="flex justify-between gap-3 py-2">
                    <span className="break-hash">
                      {i.quantity} x {i.label}
                    </span>
                    <span className="num">{usdc(i.lineAmountRaw)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <p className="mt-4 text-sm text-ink-3">
            Terms are fixed on chain. Only internal notes and tags can change after registration.
          </p>
        </Card>

        <Card>
          <h2 className="text-lg font-semibold">Networks</h2>
          <ul className="mt-3 space-y-4">
            {inv.chains.map((c) => (
              <li key={c.chainId} className="rounded-lg border border-line p-3">
                <div className="flex items-center justify-between gap-2">
                  <ChainBadge chainId={c.chainId} />
                </div>
                <dl className="mt-2 space-y-1.5 text-[15px]">
                  <KV k="Receiving wallet">
                    <HashText value={c.recipient} chainId={c.chainId} kind="address" />
                  </KV>
                  <KV k="Escrow">
                    <HashText value={c.escrow} chainId={c.chainId} kind="address" />
                  </KV>
                  <KV k="Preparation">{stage(c.prepareState)}</KV>
                  <KV k="Open for payments">{stage(c.openState)}</KV>
                  {c.closeState !== "NONE" ? (
                    <KV k="Closed to new deposits">{stage(c.closeState)}</KV>
                  ) : null}
                </dl>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <Card>
        <h2 className="text-lg font-semibold">Totals</h2>
        <dl className="mt-3 grid gap-4 sm:grid-cols-3">
          <Mini k="Confirmed collected" v={usdc(inv.totals.confirmedPrincipalRaw)} />
          <Mini k="Refunded" v={usdc(inv.totals.refundedRaw)} />
          <Mini k="Pending in escrow" v={usdc(inv.totals.pendingEscrowRaw)} />
        </dl>
      </Card>

      <section aria-labelledby="deps">
        <h2 id="deps" className="mb-3 text-lg font-semibold">
          Deposits
        </h2>
        {flatten(deposits.data).length === 0 ? (
          <EmptyState
            title="No deposits received."
            body="Payments will appear here when a supported escrow receives them."
          />
        ) : (
          <Table
            caption="Deposits for this invoice"
            head={["Amount", "Network", "Status", "Reason", "Deposited"]}
          >
            {flatten(deposits.data).map((d) => (
              <tr key={d.depositId}>
                <Td>
                  <Link
                    className="font-medium text-green underline underline-offset-4 num"
                    href={`/app/payments/${d.depositId}`}
                  >
                    {d.receivedFormatted}
                  </Link>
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
                      ? "Settled this invoice"
                      : d.reason}
                </Td>
                <Td className="whitespace-nowrap text-sm">{utc(d.depositedAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </section>

      <section aria-labelledby="tl">
        <h2 id="tl" className="mb-3 text-lg font-semibold">
          Timeline
        </h2>
        {timeline.data && timeline.data.data.length > 0 ? (
          <ol className="space-y-0 rounded-[10px] border border-line bg-surface">
            {timeline.data.data.map((t, i) => (
              <li
                key={`${t.txHash}-${t.logIndex}-${i}`}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 last:border-b-0"
              >
                <div className="min-w-0">
                  <p className="font-medium">{t.label}</p>
                  <p className="text-sm text-ink-3">
                    {chainLabel(t.chainId)} · block {t.blockNumber} · {utc(t.at)} · {t.finality}
                  </p>
                </div>
                <HashText value={t.txHash} chainId={t.chainId} />
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-ink-2">
            {inv.lifecycle === "DRAFT"
              ? "Nothing has happened on chain yet."
              : "No chain events have been indexed yet."}
          </p>
        )}
      </section>

      <Dialog open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel invoice">
        <p className="text-ink-2">
          Cancel this unpaid invoice? A payment already accepted by Reactive will still settle.
        </p>
        <div className="mt-5 flex flex-wrap gap-3">
          <SwitchNetwork chainId={LASNA_ID}>
            <Button variant="danger" loading={busy === "cancel"} onClick={() => void cancel()}>
              Sign cancellation
            </Button>
          </SwitchNetwork>
          <Button variant="ghost" onClick={() => setCancelOpen(false)}>
            Keep invoice
          </Button>
        </div>
      </Dialog>
    </>
  );
}

const STAGE: Record<string, string> = {
  ACKED: "Confirmed",
  PENDING: "Waiting",
  REQUESTED: "Requested, waiting for the network",
  NEEDS_ATTENTION: "Needs attention",
  SUPERSEDED: "No longer needed",
  NONE: "Not started",
};
const stage = (s: string) => STAGE[s] ?? s;

function KV({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[10rem_1fr]">
      <dt className="text-ink-3">{k}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}
function Mini({ k, v }: { k: string; v: string }) {
  return (
    <div>
      <dt className="text-sm text-ink-3">{k}</dt>
      <dd className="mt-0.5 text-xl font-semibold num">{v}</dd>
    </div>
  );
}
void PAYMENT_CHAINS;
