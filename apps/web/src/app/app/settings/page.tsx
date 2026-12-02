"use client";

import Link from "next/link";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { isAddress } from "viem";
import { Banner, Button, Card, Field, Input, PageHeader, Textarea } from "../../../components/ui";
import { PageTitle } from "../../../components/app-shell";
import { api, ApiError } from "../../../lib/api";
import { useSession } from "../../../lib/session";

type Defaults = {
  merchantDisplayName?: string;
  publicNote?: string;
  defaultExpiryHours?: number;
  recipients?: { base?: string; unichain?: string };
};

export default function SettingsPage() {
  const { workspace, me, refresh } = useSession();
  const d = (workspace?.defaults ?? {}) as Defaults;
  const [name, setName] = useState(workspace?.name ?? "");
  const [display, setDisplay] = useState(d.merchantDisplayName ?? "");
  const [note, setNote] = useState(d.publicNote ?? "");
  const [hours, setHours] = useState(String(d.defaultExpiryHours ?? 24));
  const [base, setBase] = useState(d.recipients?.base ?? "");
  const [uni, setUni] = useState(d.recipients?.unichain ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});

  const save = useMutation({
    mutationFn: async () => {
      const e: Record<string, string> = {};
      if (!name.trim()) e.name = "Enter a workspace name.";
      const h = Number(hours);
      if (!Number.isInteger(h) || h < 1 || h > 720)
        e.hours = "Enter a whole number of hours between 1 and 720.";
      if (base && !isAddress(base)) e.base = "Enter a valid wallet address.";
      if (uni && !isAddress(uni)) e.uni = "Enter a valid wallet address.";
      setErrors(e);
      if (Object.keys(e).length) throw new Error("validation");
      const defaults: Defaults = { defaultExpiryHours: h };
      if (display.trim()) defaults.merchantDisplayName = display.trim();
      if (note.trim()) defaults.publicNote = note.trim();
      if (base || uni)
        defaults.recipients = { ...(base ? { base } : {}), ...(uni ? { unichain: uni } : {}) };
      await api("PATCH", `/workspaces/${workspace!.id}`, { body: { name: name.trim(), defaults } });
      await refresh();
    },
  });
  const apiErr = save.error instanceof ApiError ? save.error : null;

  return (
    <>
      <PageTitle title="Settings" />
      <PageHeader
        title="Settings"
        description="Defaults apply to future drafts only. Registered invoices are immutable."
        actions={
          <Link
            className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-4 text-[15px] font-medium hover:bg-sunken"
            href="/app/settings/developers"
          >
            API keys and webhooks
          </Link>
        }
      />
      <form
        noValidate
        className="max-w-2xl space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Card>
          <h2 className="text-lg font-semibold">Workspace</h2>
          <div className="mt-4 space-y-4">
            <Field label="Workspace name" error={errors.name}>
              {(p) => (
                <Input
                  value={name}
                  maxLength={80}
                  onChange={(e) => setName(e.target.value)}
                  {...p}
                />
              )}
            </Field>
            <Field
              label="Signed-in wallet"
              hint="Only this wallet can register and cancel invoices in this workspace."
            >
              {(p) => <Input readOnly value={me?.user.wallet ?? ""} className="mono" {...p} />}
            </Field>
          </div>
        </Card>
        <Card>
          <h2 className="text-lg font-semibold">Invoice defaults</h2>
          <div className="mt-4 space-y-4">
            <Field
              label="Merchant name shown to payers"
              hint="Optional. Shown on the checkout page."
            >
              {(p) => (
                <Input
                  value={display}
                  maxLength={80}
                  onChange={(e) => setDisplay(e.target.value)}
                  {...p}
                />
              )}
            </Field>
            <Field
              label="Public note"
              hint="Optional. Shown on the checkout page. Do not put private information here."
            >
              {(p) => (
                <Textarea
                  rows={3}
                  value={note}
                  maxLength={500}
                  onChange={(e) => setNote(e.target.value)}
                  {...p}
                />
              )}
            </Field>
            <Field label="Default expiry (hours)" error={errors.hours}>
              {(p) => (
                <Input
                  inputMode="numeric"
                  value={hours}
                  onChange={(e) => setHours(e.target.value)}
                  {...p}
                />
              )}
            </Field>
            <Field
              label="Default recipient on Base Sepolia"
              hint="Where released funds arrive. Fixed per invoice once registered."
              error={errors.base}
            >
              {(p) => (
                <Input
                  className="mono"
                  value={base}
                  onChange={(e) => setBase(e.target.value)}
                  placeholder="0x…"
                  {...p}
                />
              )}
            </Field>
            <Field label="Default recipient on Unichain Sepolia" error={errors.uni}>
              {(p) => (
                <Input
                  className="mono"
                  value={uni}
                  onChange={(e) => setUni(e.target.value)}
                  placeholder="0x…"
                  {...p}
                />
              )}
            </Field>
          </div>
        </Card>
        {save.isError && !apiErr && (save.error as Error).message !== "validation" ? (
          <Banner tone="red" live="assertive" title="We could not save your settings. Try again." />
        ) : null}
        {apiErr ? (
          <Banner tone="red" live="assertive" title={apiErr.message}>
            {apiErr.requestId ? (
              <p className="text-sm">
                Request ID <span className="mono">{apiErr.requestId}</span>
              </p>
            ) : null}
          </Banner>
        ) : null}
        {save.isSuccess ? <Banner tone="green" title="Settings saved." /> : null}
        <Button type="submit" loading={save.isPending}>
          Save settings
        </Button>
      </form>
    </>
  );
}
