"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { PAYMENT_CHAINS } from "@tallyback/shared";
import {
  Button,
  Card,
  Dialog,
  EmptyState,
  ErrorBlock,
  Field,
  Input,
  LinkButton,
  LoadingBlock,
  PageHeader,
  Select,
  StatusBadge,
  Table,
  Td,
} from "../../../components/ui";
import { PageTitle } from "../../../components/app-shell";
import { useSession } from "../../../lib/session";
import { flatten, usePaged, type InvoiceRow } from "../../../lib/queries";
import { usdc, utc } from "../../../lib/format";
import { api } from "../../../lib/api";

const STATUSES = ["DRAFT", "ACTIVATING", "OPEN", "SETTLING", "PAID", "EXPIRED", "CANCELLED"];

export default function InvoicesPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const [importOpen, setImportOpen] = useState(false);
  const [importId, setImportId] = useState("");
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState("");
  const { workspace } = useSession();
  const wid = workspace!.id;
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [chain, setChain] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const params = {
    search: search || undefined,
    status: status || undefined,
    chain: chain || undefined,
    from: from ? `${from}T00:00:00Z` : undefined,
    to: to ? `${to}T23:59:59Z` : undefined,
  };
  const q = usePaged<InvoiceRow>(["invoices", wid], `/workspaces/${wid}/invoices`, params);
  const rows = flatten(q.data);
  const filtered = Boolean(search || status || chain || from || to);

  return (
    <>
      <PageTitle title="Invoices" />
      <PageHeader
        title="Invoices"
        description="Search by reference or invoice ID. Status always comes from the chain."
        actions={
          <>
            <Button variant="secondary" onClick={() => setImportOpen(true)}>
              Import invoice
            </Button>
            <a
              className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-4 text-[15px] font-medium hover:bg-sunken"
              href={`/api/v1/workspaces/${wid}/export?type=invoices`}
            >
              Export CSV
            </a>
            <LinkButton href="/app/invoices/new">Create invoice</LinkButton>
          </>
        }
      />
      <Dialog
        open={importOpen}
        onClose={() => {
          if (!importing) setImportOpen(false);
        }}
        title="Import an on-chain invoice"
      >
        <p className="text-sm text-ink-2">
          Recover an invoice registered by your wallet on this deployment. Amount, recipients and
          status are verified on chain. Original private metadata and payment links cannot be
          recovered from the chain.
        </p>
        <form
          className="mt-4 space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setImporting(true);
            setImportError("");
            try {
              const result = await api<{ id: string }>(
                "POST",
                `/workspaces/${wid}/invoices/import`,
                { body: { invoiceId: importId.trim() } },
              );
              await qc.invalidateQueries({ queryKey: ["invoices", wid] });
              setImportOpen(false);
              router.push(`/app/invoices/${result.data.id}`);
            } catch (error) {
              setImportError(
                error instanceof Error ? error.message : "The invoice could not be imported.",
              );
            } finally {
              setImporting(false);
            }
          }}
        >
          <Field label="On-chain invoice ID" error={importError}>
            {(p) => (
              <Input
                {...p}
                required
                pattern="0x[0-9a-fA-F]{64}"
                placeholder="0x..."
                value={importId}
                onChange={(e) => setImportId(e.target.value)}
              />
            )}
          </Field>
          <div className="flex gap-2">
            <Button type="submit" loading={importing}>
              Verify and import
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={importing}
              onClick={() => setImportOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      </Dialog>
      <Card>
        <form
          role="search"
          aria-label="Filter invoices"
          className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5"
          onSubmit={(e) => e.preventDefault()}
        >
          <Field label="Search">
            {(p) => (
              <Input
                type="search"
                placeholder="Reference or ID"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                {...p}
              />
            )}
          </Field>
          <Field label="Status">
            {(p) => (
              <Select value={status} onChange={(e) => setStatus(e.target.value)} {...p}>
                <option value="">All statuses</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s.charAt(0) + s.slice(1).toLowerCase()}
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
          <Field label="Created from (UTC)">
            {(p) => (
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} {...p} />
            )}
          </Field>
          <Field label="Created to (UTC)">
            {(p) => <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} {...p} />}
          </Field>
        </form>
      </Card>

      {q.isError ? (
        <ErrorBlock
          message="We could not load invoices."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading ? (
        <LoadingBlock label="Loading invoices" />
      ) : rows.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No invoices match these filters."
            body="Clear a filter or search for a different reference."
          />
        ) : (
          <EmptyState
            title="No invoices yet."
            body="Create a USDC invoice and share one payment link."
            action={<LinkButton href="/app/invoices/new">Create invoice</LinkButton>}
          />
        )
      ) : (
        <>
          <Table
            caption="Invoices"
            head={[
              "Reference",
              "Amount due",
              "Status",
              "Settled",
              "Refunded",
              "Created",
              "Expires",
            ]}
          >
            {rows.map((i) => (
              <tr key={i.id}>
                <Td>
                  <Link
                    href={`/app/invoices/${i.id}`}
                    className="font-medium text-green underline underline-offset-4"
                  >
                    <span className="break-hash">{i.reference}</span>
                  </Link>
                  <div className="text-sm text-ink-3 break-hash">{i.title}</div>
                </Td>
                <Td className="num whitespace-nowrap">{i.amountFormatted}</Td>
                <Td>
                  <StatusBadge status={i.status} />
                </Td>
                <Td className="num whitespace-nowrap">{usdc(i.totals.confirmedPrincipalRaw)}</Td>
                <Td className="num whitespace-nowrap">{usdc(i.totals.refundedRaw)}</Td>
                <Td className="whitespace-nowrap text-sm">{utc(i.createdAt)}</Td>
                <Td className="whitespace-nowrap text-sm">{utc(i.expiresAt)}</Td>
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
