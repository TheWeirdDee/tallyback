"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Badge,
  Button,
  Card,
  CopyButton,
  Dialog,
  EmptyState,
  ErrorBlock,
  Field,
  Input,
  LoadingBlock,
  PageHeader,
  Table,
  Td,
} from "../../../../components/ui";
import { PageTitle } from "../../../../components/app-shell";
import { api, ApiError, newKey } from "../../../../lib/api";
import { useSession } from "../../../../lib/session";
import { useGet } from "../../../../lib/queries";
import { utc } from "../../../../lib/format";

const SCOPES: { id: string; label: string }[] = [
  { id: "invoices:read", label: "Read invoices" },
  { id: "invoices:write", label: "Create and update invoice drafts" },
  { id: "payments:read", label: "Read payments and refunds" },
  { id: "analytics:read", label: "Read analytics" },
];
const EVENTS = [
  "invoice.registered",
  "invoice.opened",
  "deposit.received",
  "deposit.decided",
  "invoice.settled",
  "refund.completed",
  "invoice.expired",
  "invoice.cancelled",
  "operation.delivery_failed",
  "invoice.settlement_review",
];

interface KeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}
interface HookRow {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  lastVerifiedAt: string | null;
  previousSecretValidUntil: string | null;
}
interface Delivery {
  eventId: string;
  eventType: string;
  attempt: number;
  statusCode: number | null;
  errorCategory: string | null;
  attemptedAt: string;
  nextAttemptAt: string | null;
  state: string;
}

export default function DevelopersPage() {
  return (
    <>
      <PageTitle title="API keys and webhooks" />
      <PageHeader
        title="API keys and webhooks"
        description="Keys read and draft invoices. They cannot register, cancel, fund or move funds: only your wallet can."
        actions={
          <Link
            className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-4 text-[15px] font-medium hover:bg-sunken"
            href="/docs"
          >
            API documentation
          </Link>
        }
      />
      <Keys />
      <Hooks />
    </>
  );
}

function Secret({
  title,
  secret,
  onDone,
  note,
}: {
  title: string;
  secret: string;
  onDone(): void;
  note: string;
}) {
  return (
    <Dialog open onClose={onDone} title={title}>
      <p className="text-ink-2">{note}</p>
      <p
        className="mono mt-3 break-all rounded-lg border border-line bg-sunken p-3 text-sm"
        data-testid="one-time-secret"
      >
        {secret}
      </p>
      <div className="mt-4 flex flex-wrap justify-between gap-2">
        <CopyButton value={secret} label="Copy secret" copiedMessage="Secret copied" />
        <Button onClick={onDone}>I have stored it</Button>
      </div>
    </Dialog>
  );
}

function Keys() {
  const { workspace } = useSession();
  const wid = workspace!.id;
  const qc = useQueryClient();
  const q = useGet<KeyRow[]>(["keys", wid], `/workspaces/${wid}/keys`);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["invoices:read"]);
  const [days, setDays] = useState("90");
  const [err, setErr] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error("Give the key a name so you can recognise it later.");
      if (scopes.length === 0) throw new Error("Select at least one permission.");
      const d = Number(days);
      if (!Number.isInteger(d) || d < 1 || d > 365)
        throw new Error("Expiry must be between 1 and 365 days.");
      return (
        await api<{ key: KeyRow; secret: string }>("POST", `/workspaces/${wid}/keys`, {
          body: { name: name.trim(), scopes, expiresInDays: d },
        })
      ).data;
    },
    onSuccess: (r) => {
      setSecret(r.secret);
      setName("");
      setErr(null);
      void qc.invalidateQueries({ queryKey: ["keys", wid] });
    },
    onError: (e) => setErr(e instanceof ApiError ? e.message : (e as Error).message),
  });
  const revoke = useMutation({
    mutationFn: (id: string) => api("DELETE", `/workspaces/${wid}/keys/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["keys", wid] }),
  });
  const rows = q.data?.data ?? [];
  return (
    <section aria-labelledby="keys-h" className="space-y-4">
      <h2 id="keys-h" className="text-xl font-semibold">
        API keys
      </h2>
      <Card>
        <form
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Field label="Key name">
            {(p) => (
              <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} {...p} />
            )}
          </Field>
          <fieldset>
            <legend className="mb-1 text-[15px] font-medium">Permissions</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {SCOPES.map((s) => (
                <label
                  key={s.id}
                  className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3"
                >
                  <input
                    type="checkbox"
                    className="size-5 accent-green"
                    checked={scopes.includes(s.id)}
                    onChange={(e) =>
                      setScopes(
                        e.target.checked ? [...scopes, s.id] : scopes.filter((x) => x !== s.id),
                      )
                    }
                  />
                  <span>{s.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="max-w-xs">
            <Field label="Expires after (days)">
              {(p) => (
                <Input
                  inputMode="numeric"
                  value={days}
                  onChange={(e) => setDays(e.target.value)}
                  {...p}
                />
              )}
            </Field>
          </div>
          {err ? (
            <p role="alert" className="font-medium text-red">
              {err}
            </p>
          ) : null}
          <Button type="submit" loading={create.isPending}>
            Create key
          </Button>
        </form>
      </Card>
      {q.isError ? (
        <ErrorBlock
          message="We could not load API keys."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading ? (
        <LoadingBlock label="Loading keys" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No API keys yet."
          body="Create a key to read invoices and payments from your own systems."
        />
      ) : (
        <Table
          caption="API keys"
          head={["Name", "Prefix", "Permissions", "Last used", "Status", ""]}
        >
          {rows.map((k) => (
            <tr key={k.id}>
              <Td className="font-medium">{k.name}</Td>
              <Td className="mono text-sm">{k.keyPrefix}</Td>
              <Td className="text-sm">{k.scopes.join(", ")}</Td>
              <Td className="whitespace-nowrap text-sm">
                {k.lastUsedAt ? utc(k.lastUsedAt) : "Never"}
              </Td>
              <Td>
                {k.revokedAt ? (
                  <Badge tone="neutral">Revoked</Badge>
                ) : k.expiresAt && new Date(k.expiresAt) < new Date() ? (
                  <Badge tone="neutral">Expired</Badge>
                ) : (
                  <Badge tone="green">Active</Badge>
                )}
              </Td>
              <Td>
                {!k.revokedAt ? (
                  <Button
                    variant="secondary"
                    aria-label={`Revoke key ${k.name}`}
                    loading={revoke.isPending && revoke.variables === k.id}
                    onClick={() => {
                      if (
                        window.confirm(
                          `Revoke ${k.name}? Systems using it stop working immediately.`,
                        )
                      )
                        revoke.mutate(k.id);
                    }}
                  >
                    Revoke
                  </Button>
                ) : null}
              </Td>
            </tr>
          ))}
        </Table>
      )}
      {secret ? (
        <Secret
          title="Your new API key"
          secret={secret}
          onDone={() => setSecret(null)}
          note="This is the only time the full key is shown. Store it in a secret manager. If you lose it, revoke it and create another."
        />
      ) : null}
    </section>
  );
}

function Hooks() {
  const { workspace } = useSession();
  const wid = workspace!.id;
  const qc = useQueryClient();
  const q = useGet<HookRow[]>(["hooks", wid], `/workspaces/${wid}/webhooks`);
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["*"]);
  const [err, setErr] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ title: string; value: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["hooks", wid] });
  const create = useMutation({
    mutationFn: async () => {
      if (!/^https?:\/\//i.test(url.trim()))
        throw new Error("Enter a full web address that starts with https://.");
      if (events.length === 0) throw new Error("Select at least one event.");
      return (
        await api<{ webhook: HookRow; secret: string }>("POST", `/workspaces/${wid}/webhooks`, {
          body: { url: url.trim(), events },
        })
      ).data;
    },
    onSuccess: (r) => {
      setSecret({ title: "Your signing secret", value: r.secret });
      setUrl("");
      setErr(null);
      void refresh();
    },
    onError: (e) =>
      setErr(
        e instanceof ApiError
          ? (Object.values(e.fieldErrors)[0] ?? e.message)
          : (e as Error).message,
      ),
  });
  const rotate = useMutation({
    mutationFn: async (id: string) =>
      (
        await api<{ webhook: HookRow; secret: string }>(
          "POST",
          `/workspaces/${wid}/webhooks/${id}/rotate-secret`,
        )
      ).data,
    onSuccess: (r) => {
      setSecret({ title: "Your new signing secret", value: r.secret });
      void refresh();
    },
  });
  const toggle = useMutation({
    mutationFn: (h: HookRow) =>
      api("PATCH", `/workspaces/${wid}/webhooks/${h.id}`, { body: { active: !h.active } }),
    onSuccess: () => refresh(),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api("DELETE", `/workspaces/${wid}/webhooks/${id}`),
    onSuccess: () => refresh(),
  });
  const rows = q.data?.data ?? [];
  const all = events.includes("*");
  return (
    <section aria-labelledby="hooks-h" className="space-y-4">
      <h2 id="hooks-h" className="text-xl font-semibold">
        Webhooks
      </h2>
      <Card>
        <form
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Field
            label="Endpoint URL"
            hint="Must be a public https address. Private and local addresses are refused."
          >
            {(p) => (
              <Input
                type="url"
                inputMode="url"
                placeholder="https://example.com/tallyback"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                {...p}
              />
            )}
          </Field>
          <fieldset>
            <legend className="mb-1 text-[15px] font-medium">Events</legend>
            <label className="mb-2 flex min-h-11 items-center gap-3 rounded-lg border border-line px-3">
              <input
                type="checkbox"
                className="size-5 accent-green"
                checked={all}
                onChange={(e) => setEvents(e.target.checked ? ["*"] : [])}
              />
              <span>All events</span>
            </label>
            {!all ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {EVENTS.map((ev) => (
                  <label
                    key={ev}
                    className="flex min-h-11 items-center gap-3 rounded-lg border border-line px-3"
                  >
                    <input
                      type="checkbox"
                      className="size-5 accent-green"
                      checked={events.includes(ev)}
                      onChange={(e) =>
                        setEvents(
                          e.target.checked ? [...events, ev] : events.filter((x) => x !== ev),
                        )
                      }
                    />
                    <span className="mono text-sm">{ev}</span>
                  </label>
                ))}
              </div>
            ) : null}
          </fieldset>
          {err ? (
            <p role="alert" className="font-medium text-red">
              {err}
            </p>
          ) : null}
          <Button type="submit" loading={create.isPending}>
            Add endpoint
          </Button>
        </form>
      </Card>
      {q.isError ? (
        <ErrorBlock
          message="We could not load webhooks."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading ? (
        <LoadingBlock label="Loading webhooks" />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No webhook endpoints yet."
          body="Add an endpoint to receive signed events when invoices and payments change."
        />
      ) : (
        <ul className="space-y-4">
          {rows.map((h) => (
            <li key={h.id}>
              <Card>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-all font-medium">{h.url}</p>
                    <p className="mt-1 text-sm text-ink-2">
                      {h.events.includes("*") ? "All events" : h.events.join(", ")}
                    </p>
                    {h.previousSecretValidUntil ? (
                      <p className="mt-1 text-sm text-amber">
                        The previous secret also works until {utc(h.previousSecretValidUntil)}.
                      </p>
                    ) : null}
                  </div>
                  <Badge tone={h.active ? "green" : "neutral"}>
                    {h.active ? "Active" : "Paused"}
                  </Badge>
                </div>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    onClick={() => setOpen(open === h.id ? null : h.id)}
                    aria-expanded={open === h.id}
                  >
                    Deliveries
                  </Button>
                  <Button
                    variant="secondary"
                    loading={toggle.isPending && toggle.variables?.id === h.id}
                    onClick={() => toggle.mutate(h)}
                  >
                    {h.active ? "Pause" : "Resume"}
                  </Button>
                  <Button
                    variant="secondary"
                    loading={rotate.isPending && rotate.variables === h.id}
                    onClick={() => rotate.mutate(h.id)}
                  >
                    Rotate secret
                  </Button>
                  <Button
                    variant="secondary"
                    aria-label={`Delete endpoint ${h.url}`}
                    onClick={() => {
                      if (
                        window.confirm(
                          "Delete this endpoint? Pending deliveries to it are dropped.",
                        )
                      )
                        remove.mutate(h.id);
                    }}
                  >
                    Delete
                  </Button>
                </div>
                {open === h.id ? <Deliveries wid={wid} hook={h.id} /> : null}
              </Card>
            </li>
          ))}
        </ul>
      )}
      {secret ? (
        <Secret
          title={secret.title}
          secret={secret.value}
          onDone={() => setSecret(null)}
          note="This is the only time the secret is shown. Use it to verify the Tallyback-Signature header on each delivery."
        />
      ) : null}
    </section>
  );
}

function Deliveries({ wid, hook }: { wid: string; hook: string }) {
  const qc = useQueryClient();
  const q = useGet<Delivery[]>(
    ["deliveries", hook],
    `/workspaces/${wid}/webhooks/${hook}/deliveries`,
    { refetchMs: 10_000 },
  );
  const redeliver = useMutation({
    mutationFn: (eventId: string) =>
      api("POST", `/workspaces/${wid}/webhooks/${hook}/redeliver/${encodeURIComponent(eventId)}`, {
        headers: { "idempotency-key": newKey() },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["deliveries", hook] }),
  });
  const rows = q.data?.data ?? [];
  return (
    <div className="mt-4 border-t border-line pt-4">
      {q.isError ? (
        <ErrorBlock
          message="We could not load deliveries."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading ? (
        <LoadingBlock label="Loading deliveries" />
      ) : rows.length === 0 ? (
        <p className="text-ink-2">No deliveries yet.</p>
      ) : (
        <Table caption="Recent delivery attempts" head={["Event", "Attempt", "Result", "When", ""]}>
          {rows.map((d, i) => (
            <tr key={`${d.eventId}-${d.attempt}-${i}`}>
              <Td className="text-sm">
                <span className="mono">{d.eventType}</span>
              </Td>
              <Td className="num">{d.attempt}</Td>
              <Td>
                {d.statusCode ? `HTTP ${d.statusCode}` : (d.errorCategory ?? "Pending")}
                {d.nextAttemptAt ? (
                  <span className="block text-sm text-ink-3">
                    Next attempt {utc(d.nextAttemptAt)}
                  </span>
                ) : null}
              </Td>
              <Td className="whitespace-nowrap text-sm">{utc(d.attemptedAt)}</Td>
              <Td>
                <Button
                  variant="secondary"
                  aria-label={`Send ${d.eventType} again`}
                  loading={redeliver.isPending && redeliver.variables === d.eventId}
                  onClick={() => redeliver.mutate(d.eventId)}
                >
                  Send again
                </Button>
              </Td>
            </tr>
          ))}
        </Table>
      )}
      {redeliver.isError ? (
        <p role="alert" className="mt-2 font-medium text-red">
          Could not queue the delivery. Try again shortly.
        </p>
      ) : null}
    </div>
  );
}
