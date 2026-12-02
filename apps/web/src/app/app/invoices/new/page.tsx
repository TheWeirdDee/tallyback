"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { useAccount, useBalance } from "wagmi";
import {
  FAUCETS,
  LASNA_ID,
  PAYMENT_CHAINS,
  formatUsdc,
  isValidInvoiceAmount,
  lineAmountRaw,
  parseUsdc,
} from "@tallyback/shared";
import {
  Banner,
  Button,
  Card,
  Field,
  Input,
  LinkButton,
  PageHeader,
  Textarea,
} from "../../../../components/ui";
import { PageTitle } from "../../../../components/app-shell";
import { SwitchNetwork } from "../../../../components/wallet";
import { api, ApiError, newKey } from "../../../../lib/api";
import { useSession } from "../../../../lib/session";
import { describeWalletError, useWalletTx, type PreparedTx } from "../../../../lib/wallet-tx";

interface Line {
  label: string;
  quantity: string;
  price: string;
}

const EXPIRY_PRESETS = [
  { label: "1 hour", hours: 1 },
  { label: "24 hours", hours: 24 },
  { label: "3 days", hours: 72 },
  { label: "7 days", hours: 168 },
];

const defaultRef = () =>
  `INV-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Math.floor(Math.random() * 900 + 100)}`;

interface Draft {
  id: string;
  publicId: string;
  registrationTransaction: PreparedTx;
  warnings: string[];
}

export default function NewInvoice() {
  const router = useRouter();
  const { workspace } = useSession();
  const { address } = useAccount();
  const sendTx = useWalletTx();
  const wid = workspace!.id;
  const defaults = (workspace?.defaults ?? {}) as {
    merchantDisplayName?: string;
    defaultExpiryHours?: number;
    recipients?: { base?: string; unichain?: string };
  };

  const [reference, setReference] = useState(defaultRef);
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [hours, setHours] = useState(defaults.defaultExpiryHours ?? 24);
  const [chains, setChains] = useState<number[]>(PAYMENT_CHAINS.map((c) => c.id));
  const [recBase, setRecBase] = useState(defaults.recipients?.base ?? "");
  const [recUni, setRecUni] = useState(defaults.recipients?.unichain ?? "");
  const [displayName, setDisplayName] = useState(defaults.merchantDisplayName ?? "");
  const [customerName, setCustomerName] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [note, setNote] = useState("");
  const [useItems, setUseItems] = useState(false);
  const [lines, setLines] = useState<Line[]>([{ label: "", quantity: "1", price: "" }]);

  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState<null | "draft" | "wallet" | "confirm">(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<{
    tone: "red" | "amber";
    text: string;
    requestId?: string;
  } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const idemKey = useRef(newKey());

  const lasnaBal = useBalance({ address, chainId: LASNA_ID, query: { enabled: !!address } });
  const amountRaw = parseUsdc(amount);

  const itemTotal = useMemo(() => {
    let sum = 0n;
    for (const l of lines) {
      const unit = parseUsdc(l.price);
      const line = unit === null ? null : lineAmountRaw(l.quantity || "0", unit);
      if (line === null) return null;
      sum += line;
    }
    return sum;
  }, [lines]);

  function recipientFor(chainId: number): string {
    const v = chainId === PAYMENT_CHAINS[0].id ? recBase : recUni;
    return v.trim() || (address ?? "");
  }

  function validate(): boolean {
    const e: Record<string, string> = {};
    if (!reference.trim()) e.reference = "Enter a reference.";
    if (!title.trim()) e.title = "Enter a title.";
    if (amountRaw === null || !isValidInvoiceAmount(amountRaw))
      e.amount = "Enter a USDC amount from 1 to 100,000 with no more than six decimal places.";
    if (chains.length === 0) e.chains = "Choose Base Sepolia, Unichain Sepolia or both.";
    for (const c of chains)
      if (!/^0x[0-9a-fA-F]{40}$/.test(recipientFor(c)))
        e[`rec${c}`] = "Enter a valid receiving wallet for this network.";
    if (useItems) {
      if (itemTotal === null)
        e.items = "Each line needs a label, a quantity and a unit price in USDC.";
      else if (amountRaw !== null && itemTotal !== amountRaw)
        e.items = `Line items total ${formatUsdc(itemTotal)} USDC but the invoice amount is ${amountRaw !== null ? formatUsdc(amountRaw) : "not set"} USDC.`;
    }
    setErrors(e);
    return Object.keys(e).length === 0;
  }

  function body() {
    const recipients: Record<string, string> = {};
    for (const c of chains) recipients[String(c)] = recipientFor(c);
    return {
      reference: reference.trim(),
      title: title.trim(),
      amountRaw: amountRaw!.toString(),
      expiresAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
      acceptedChains: chains,
      recipients,
      ...(useItems
        ? {
            items: lines.map((l) => ({
              label: l.label.trim(),
              quantity: l.quantity.trim(),
              unitAmountRaw: parseUsdc(l.price)!.toString(),
            })),
          }
        : {}),
      ...(customerName || customerEmail
        ? {
            customer: {
              ...(customerName ? { name: customerName } : {}),
              ...(customerEmail ? { email: customerEmail } : {}),
            },
          }
        : {}),
      ...(note ? { note } : {}),
      ...(displayName ? { merchantDisplayName: displayName } : {}),
    };
  }

  async function register() {
    setBanner(null);
    setErrors({});
    try {
      let d = draft;
      if (!d) {
        setBusy("draft");
        // The same idempotency key is reused for this form, so a retry never creates a second draft.
        const res = await api<Draft>("POST", `/workspaces/${wid}/invoices`, {
          body: body(),
          headers: { "idempotency-key": idemKey.current },
        });
        d = res.data;
        setDraft(d);
      }
      setBusy("wallet");
      const sent = await sendTx(d.registrationTransaction, async (hash) => {
        // Tell the API which transaction to look for. Chain state stays the source of truth.
        await api("POST", `/workspaces/${wid}/invoices/${d!.id}/registration`, {
          body: { txHash: hash },
        }).catch(() => undefined);
      });
      setBusy("confirm");
      if (sent.status !== "success") {
        setBanner({
          tone: "red",
          text: "The registration transaction failed on Reactive Lasna. No invoice was activated. Check your lREACT balance and try again.",
        });
        setBusy(null);
        return;
      }
      router.push(`/app/invoices/${d.id}?registered=1`);
    } catch (e) {
      setBusy(null);
      if (e instanceof ApiError) {
        if (e.status === 422 || e.status === 400) {
          setErrors(e.fieldErrors);
          setReviewing(false);
          setBanner({ tone: "red", text: e.body.message, requestId: e.requestId });
        } else {
          setBanner({ tone: "red", text: e.body.message, requestId: e.requestId });
        }
        return;
      }
      const w = describeWalletError(e, LASNA_ID);
      setBanner({ tone: w.rejected ? "amber" : "red", text: w.message });
    }
  }

  const summary = amountRaw !== null ? `${formatUsdc(amountRaw)} USDC` : "";

  return (
    <>
      <PageTitle title="Create invoice" />
      <PageHeader
        title="Create invoice"
        description="Fix the terms once. After you register, nobody can change the amount, deadline or receiving wallets."
      />
      {banner ? (
        <Banner tone={banner.tone} live="assertive" title={banner.text}>
          {banner.requestId ? (
            <p className="text-sm">
              Request ID <span className="mono">{banner.requestId}</span>
            </p>
          ) : null}
        </Banner>
      ) : null}

      {!reviewing ? (
        <form
          className="space-y-5"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (validate()) setReviewing(true);
            else document.getElementById("form-errors")?.focus();
          }}
        >
          {Object.keys(errors).length > 0 ? (
            <div
              id="form-errors"
              tabIndex={-1}
              role="alert"
              className="rounded-lg border border-red/30 bg-red-soft px-4 py-3 text-red outline-none"
            >
              <p className="font-semibold">Fix these before continuing</p>
              <ul className="mt-1 list-disc pl-5 text-[15px]">
                {Object.values(errors).map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            </div>
          ) : null}

          <Card>
            <h2 className="text-lg font-semibold">Invoice</h2>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <Field
                label="Reference"
                error={errors.reference}
                hint="Your own invoice number. Not unique on chain."
              >
                {(p) => (
                  <Input
                    value={reference}
                    maxLength={64}
                    onChange={(e) => setReference(e.target.value)}
                    {...p}
                  />
                )}
              </Field>
              <Field label="Title" error={errors.title}>
                {(p) => (
                  <Input
                    value={title}
                    maxLength={140}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Website design"
                    {...p}
                  />
                )}
              </Field>
              <Field
                label="Amount due (USDC)"
                error={errors.amount}
                hint="From 1 to 100,000 USDC. Up to six decimals."
              >
                {(p) => (
                  <Input
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="10.00"
                    {...p}
                  />
                )}
              </Field>
              <Field
                label="Expires in"
                hint="Counted from registration. Payments must reach the coordinator before this time."
              >
                {(p) => (
                  <select
                    value={hours}
                    onChange={(e) => setHours(Number(e.target.value))}
                    className="min-h-11 w-full rounded-lg border border-line-strong bg-surface px-3 text-[15px]"
                    {...p}
                  >
                    {EXPIRY_PRESETS.map((x) => (
                      <option key={x.hours} value={x.hours}>
                        {x.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
          </Card>

          <Card>
            <h2 className="text-lg font-semibold">Networks and receiving wallets</h2>
            <p className="mt-1 text-ink-2">
              Choose where your client can pay. Money stays on the network it was paid on; there is
              no bridge.
            </p>
            <fieldset className="mt-4">
              <legend className="sr-only">Accepted networks</legend>
              <div className="space-y-4">
                {PAYMENT_CHAINS.map((c) => {
                  const on = chains.includes(c.id);
                  return (
                    <div key={c.id} className="rounded-lg border border-line p-4">
                      <label className="flex items-center gap-3 font-medium">
                        <input
                          type="checkbox"
                          className="h-5 w-5 accent-green"
                          checked={on}
                          onChange={(e) =>
                            setChains((v) =>
                              e.target.checked ? [...v, c.id] : v.filter((x) => x !== c.id),
                            )
                          }
                        />
                        {c.name}
                      </label>
                      {on ? (
                        <div className="mt-3">
                          <Field
                            label={`Receiving wallet on ${c.name}`}
                            error={errors[`rec${c.id}`]}
                            hint="Leave empty to use your connected wallet."
                          >
                            {(p) => (
                              <Input
                                className="mono"
                                placeholder={address ?? "0x..."}
                                value={c.id === PAYMENT_CHAINS[0].id ? recBase : recUni}
                                onChange={(e) =>
                                  c.id === PAYMENT_CHAINS[0].id
                                    ? setRecBase(e.target.value)
                                    : setRecUni(e.target.value)
                                }
                                {...p}
                              />
                            )}
                          </Field>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              {errors.chains ? (
                <p role="alert" className="mt-2 text-sm font-medium text-red">
                  {errors.chains}
                </p>
              ) : null}
            </fieldset>
          </Card>

          <Card>
            <h2 className="text-lg font-semibold">Details</h2>
            <label className="mt-3 flex items-center gap-3">
              <input
                type="checkbox"
                className="h-5 w-5 accent-green"
                checked={useItems}
                onChange={(e) => setUseItems(e.target.checked)}
              />
              Add line items (they must add up to the amount due)
            </label>
            {useItems ? (
              <div className="mt-4 space-y-3">
                {lines.map((l, i) => (
                  <div key={i} className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto]">
                    <Field label={`Item ${i + 1} label`}>
                      {(p) => (
                        <Input
                          value={l.label}
                          onChange={(e) =>
                            setLines((v) =>
                              v.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)),
                            )
                          }
                          {...p}
                        />
                      )}
                    </Field>
                    <Field label="Quantity">
                      {(p) => (
                        <Input
                          inputMode="decimal"
                          value={l.quantity}
                          onChange={(e) =>
                            setLines((v) =>
                              v.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)),
                            )
                          }
                          {...p}
                        />
                      )}
                    </Field>
                    <Field label="Unit price (USDC)">
                      {(p) => (
                        <Input
                          inputMode="decimal"
                          value={l.price}
                          onChange={(e) =>
                            setLines((v) =>
                              v.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)),
                            )
                          }
                          {...p}
                        />
                      )}
                    </Field>
                    <div className="flex items-end">
                      {lines.length > 1 ? (
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => setLines((v) => v.filter((_, j) => j !== i))}
                        >
                          Remove
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setLines((v) => [...v, { label: "", quantity: "1", price: "" }])}
                  >
                    Add line
                  </Button>
                  <span className="text-sm text-ink-2 num">
                    Total:{" "}
                    {itemTotal === null ? "complete every line" : `${formatUsdc(itemTotal)} USDC`}
                  </span>
                </div>
                {errors.items ? (
                  <p role="alert" className="text-sm font-medium text-red">
                    {errors.items}
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <Field
                label="Merchant display name (optional)"
                hint="Shown to your client on the payment page."
              >
                {(p) => (
                  <Input
                    value={displayName}
                    maxLength={80}
                    onChange={(e) => setDisplayName(e.target.value)}
                    {...p}
                  />
                )}
              </Field>
              <Field
                label="Customer name (optional)"
                hint="Private. Never put on chain or shown publicly."
              >
                {(p) => (
                  <Input
                    value={customerName}
                    maxLength={120}
                    onChange={(e) => setCustomerName(e.target.value)}
                    {...p}
                  />
                )}
              </Field>
              <Field label="Customer email (optional)" hint="Private. Stored encrypted.">
                {(p) => (
                  <Input
                    type="email"
                    value={customerEmail}
                    maxLength={254}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    {...p}
                  />
                )}
              </Field>
              <div className="sm:col-span-2">
                <Field label="Public note (optional)" hint="Shown on the payment page.">
                  {(p) => (
                    <Textarea
                      value={note}
                      maxLength={1000}
                      onChange={(e) => setNote(e.target.value)}
                      {...p}
                    />
                  )}
                </Field>
              </div>
            </div>
          </Card>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit">Review terms</Button>
            <LinkButton href="/app/invoices" variant="ghost">
              Cancel
            </LinkButton>
          </div>
        </form>
      ) : (
        <div className="space-y-5">
          <Card>
            <h2 className="text-lg font-semibold">Review</h2>
            <p className="mt-1 text-ink-2">
              Review the amount, expiry and receiving wallet for each chain. These payment terms
              cannot be edited after registration.
            </p>
            <dl className="mt-5 grid gap-x-8 gap-y-4 sm:grid-cols-2">
              <Row k="Reference" v={reference} />
              <Row k="Title" v={title} />
              <Row k="Amount due" v={summary} strong />
              <Row k="Expires" v={`${hours} hours after registration`} />
              {chains.map((c) => (
                <Row
                  key={c}
                  k={`Receiving wallet on ${PAYMENT_CHAINS.find((p) => p.id === c)!.name}`}
                  v={recipientFor(c)}
                  mono
                />
              ))}
              {useItems ? (
                <Row
                  k="Line items"
                  v={`${lines.length} item${lines.length === 1 ? "" : "s"}, total ${itemTotal === null ? "n/a" : formatUsdc(itemTotal)} USDC`}
                />
              ) : null}
            </dl>
          </Card>

          <Card>
            <h2 className="text-lg font-semibold">Sign with your wallet</h2>
            <p className="mt-1 text-ink-2">
              Registering is a transaction on Reactive Lasna. It costs lREACT in network fees, and
              no USDC moves.
            </p>
            {lasnaBal.isSuccess && lasnaBal.data.value === 0n ? (
              <div className="mt-3">
                <Banner tone="amber" title="You need lREACT for network fees.">
                  Your wallet has no lREACT on Reactive Lasna.{" "}
                  <a
                    className="font-medium underline"
                    href={FAUCETS.lasnaDocs}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Get testnet tokens<span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </Banner>
              </div>
            ) : null}
            {draft?.warnings.includes("DUPLICATE_REFERENCE") ? (
              <div className="mt-3">
                <Banner tone="amber" title="Another invoice already uses this reference.">
                  You can still continue. References are for your own records.
                </Banner>
              </div>
            ) : null}
            <div className="mt-4 flex flex-wrap items-center gap-3">
              <SwitchNetwork chainId={LASNA_ID}>
                <Button loading={busy !== null} onClick={() => void register()}>
                  Sign and register invoice
                </Button>
              </SwitchNetwork>
              <Button variant="ghost" disabled={busy !== null} onClick={() => setReviewing(false)}>
                Edit terms
              </Button>
            </div>
            {busy === "wallet" ? (
              <p role="status" className="mt-3 text-ink-2">
                Confirm the transaction in your wallet.
              </p>
            ) : null}
            {busy === "confirm" ? (
              <p role="status" className="mt-3 text-ink-2">
                Waiting for registration on Reactive Lasna.
              </p>
            ) : null}
            {draft && busy === null ? (
              <p className="mt-3 text-sm text-ink-3">
                Your draft is saved. Retrying uses the same draft.
              </p>
            ) : null}
          </Card>
        </div>
      )}
    </>
  );
}

function Row({ k, v, strong, mono }: { k: string; v: string; strong?: boolean; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-ink-3">{k}</dt>
      <dd
        className={`mt-0.5 break-hash ${strong ? "text-lg font-semibold" : ""} ${mono ? "mono" : ""}`}
      >
        {v || "Not set"}
      </dd>
    </div>
  );
}
