"use client";

import { useEffect, useMemo, useState } from "react";
import { useAccount, useBalance, useChainId } from "wagmi";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { formatEther } from "viem";
import {
  chainLabel,
  DEPOSIT_RECEIVED_TOPIC,
  formatUsdc,
  MAX_DEPOSIT_RAW,
  parseUsdc,
} from "@tallyback/shared";
import {
  Banner,
  Button,
  Card,
  ErrorBlock,
  Field,
  HashText,
  Input,
  LoadingBlock,
  TestnetChip,
} from "../../../components/ui";
import { ConnectOptions, SwitchNetwork } from "../../../components/wallet";
import { DepositStatusCard } from "../../../components/deposit-status";
import { api, ApiError } from "../../../lib/api";
import { useGet } from "../../../lib/queries";
import { describeWalletError, useWalletTx } from "../../../lib/wallet-tx";
import { relative, usdc, utc } from "../../../lib/format";

interface ChainOption {
  chainId: number;
  name: string;
  nativeSymbol: string;
  token: { address: string };
  escrow: string;
  recipient: string;
  localPhase: number;
  explorer: string;
}
interface PublicInvoice {
  publicId: string;
  reference: string;
  title: string;
  merchantDisplayName: string | null;
  amountRaw: string;
  amountFormatted: string;
  expiresAt: string;
  note: string | null;
  displayStatus: string;
  chainOptions: ChainOption[];
  termsHash: string | null;
  coordinator: string;
  payable: boolean;
  verification: "MATCH" | "MISMATCH" | "UNAVAILABLE" | "NOT_REGISTERED";
  stale: boolean;
  asOf: string;
  faucets: { circleUsdc: string };
}
interface Prepared {
  chainId: number;
  amountRaw: string;
  balanceRaw: string;
  allowanceRaw: string;
  needsApproval: boolean;
  steps: {
    type: "approve" | "deposit";
    to: string;
    data: string;
    value: "0";
    simulated: string;
    simulationNote: string | null;
  }[];
  warnings: string[];
  outcomePreview: "EXACT" | "PARTIAL" | "EXCESS";
}
interface Saved {
  chainId: number;
  txHash?: string;
  depositId?: string;
}

const storeKey = (id: string) => `tb:pay:${id}`;
function loadSaved(id: string): Saved | null {
  try {
    const v = localStorage.getItem(storeKey(id));
    return v ? (JSON.parse(v) as Saved) : null;
  } catch {
    return null;
  }
}
function save(id: string, s: Saved | null) {
  try {
    if (s) localStorage.setItem(storeKey(id), JSON.stringify(s));
    else localStorage.removeItem(storeKey(id));
  } catch {
    /* storage unavailable: the page still works, it just cannot resume */
  }
}

export function Checkout({ publicId }: { publicId: string }) {
  const inv = useGet<PublicInvoice>(["pub-invoice", publicId], `/public/invoices/${publicId}`, {
    refetchMs: 5000,
  });
  const [saved, setSaved] = useState<Saved | null>(null);
  useEffect(() => setSaved(loadSaved(publicId)), [publicId]);
  const update = (s: Saved | null) => {
    setSaved(s);
    save(publicId, s);
  };

  if (inv.isError && !inv.data) {
    return inv.error.status === 404 ? (
      <Banner tone="amber" title="This invoice link is not valid.">
        Check the link with the merchant who sent it.
      </Banner>
    ) : (
      <ErrorBlock
        message="We cannot verify the current payment status. Do not pay again until you check the transaction."
        requestId={inv.error.requestId}
        onRetry={() => void inv.refetch()}
      />
    );
  }
  if (!inv.data) return <LoadingBlock label="Loading invoice" />;
  const i = inv.data.data;
  const staleNote = inv.isError || i.stale;

  return (
    <div className="space-y-6">
      <header>
        <TestnetChip />
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">Pay invoice {i.reference}</h1>
        <p className="mt-1 text-lg">
          Amount due:{" "}
          <span className="num font-semibold">{formatUsdc(BigInt(i.amountRaw))} USDC</span>
        </p>
        {i.merchantDisplayName ? (
          <p className="mt-1 text-ink-2">From {i.merchantDisplayName}</p>
        ) : null}
      </header>
      <Banner
        tone="amber"
        live="off"
        title="Testnet only. These tokens have no monetary value. Do not send real funds."
      />
      {staleNote ? (
        <Banner
          tone="amber"
          title={`Live status is delayed. Last checked ${utc(i.asOf)}. View the contract for the latest state.`}
        />
      ) : null}

      <Card>
        <h2 className="text-lg font-semibold">{i.title}</h2>
        {i.note ? <p className="mt-1 whitespace-pre-line text-ink-2">{i.note}</p> : null}
        <dl className="mt-4 grid gap-x-8 gap-y-3 text-[15px] sm:grid-cols-2">
          <Item k="Amount due">
            <span className="num">{usdc(i.amountRaw)}</span>
          </Item>
          <Item k="Deadline">
            {utc(i.expiresAt)} ({relative(i.expiresAt)})
          </Item>
          <Item k="Token">USDC, 6 decimals</Item>
          <Item k="Settlement coordinator">
            <HashText value={i.coordinator} chainId={5318007} kind="address" />
          </Item>
          {i.chainOptions.map((o) => (
            <Item key={o.chainId} k={`Merchant receives on ${o.name}`}>
              <HashText value={o.recipient} chainId={o.chainId} kind="address" />
            </Item>
          ))}
        </dl>
        <p className="mt-4 text-sm text-ink-2">
          {i.verification === "MATCH"
            ? "These terms were read from the contracts just now and match the merchant's record."
            : i.verification === "MISMATCH"
              ? "The terms on the contracts do not match the merchant's record. Payment is disabled."
              : i.verification === "NOT_REGISTERED"
                ? "These terms are not registered on the settlement coordinator yet."
                : "The contracts could not be read right now."}
        </p>
      </Card>

      <StatusGate invoice={i} saved={saved} publicId={publicId} onSaved={update} />

      {saved?.depositId ? (
        <DepositStatusCard publicId={publicId} depositId={saved.depositId} />
      ) : saved?.txHash ? (
        <PendingTx
          publicId={publicId}
          saved={saved}
          onFound={(depositId) => update({ ...saved, depositId })}
          onClear={() => update(null)}
        />
      ) : null}

      <Rules />
    </div>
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

function Rules() {
  return (
    <Card>
      <h2 className="text-lg font-semibold">Before you pay</h2>
      <ul className="mt-3 list-disc space-y-2 pl-5 text-[15px] text-ink-2">
        <li>
          Payment must reach the settlement coordinator before expiry. Delayed or ineligible
          deposits are returned when delivery succeeds.
        </li>
        <li>
          If another deposit settles this invoice first, your deposit is returned to the wallet that
          sent it, on this network. Network fees are not refunded.
        </li>
        <li>
          Use the Pay button. Sending tokens directly to the contract will not pay this invoice and
          may be unrecoverable.
        </li>
      </ul>
    </Card>
  );
}

/** Chooses between the payment form and the message for the invoice's current state. */
function StatusGate({
  invoice: i,
  saved,
  publicId,
  onSaved,
}: {
  invoice: PublicInvoice;
  saved: Saved | null;
  publicId: string;
  onSaved(s: Saved | null): void;
}) {
  if (i.verification === "MISMATCH" || i.verification === "UNAVAILABLE") {
    return (
      <Banner
        tone="red"
        live="assertive"
        title="We cannot verify the current payment status. Do not pay again until you check the transaction."
      >
        Payment is switched off until the contract terms can be read and match.
      </Banner>
    );
  }
  switch (i.displayStatus) {
    case "PAID":
      return (
        <Banner tone="green" title="This invoice is already paid. No further payment is needed." />
      );
    case "EXPIRED":
      return (
        <Banner
          tone="neutral"
          title="This invoice has expired. Ask the merchant for a new payment link."
        />
      );
    case "CANCELLED":
      return (
        <Banner
          tone="neutral"
          title="The merchant cancelled this invoice. Ask for a new payment link."
        />
      );
    case "SETTLING":
      return (
        <Banner
          tone="neutral"
          title="This invoice has an accepted payment that is still being delivered. No further payment is needed."
        />
      );
    case "DRAFT":
    case "ACTIVATING":
      return (
        <Banner
          tone="neutral"
          title="Preparing payment contracts on your selected networks. The link is not ready yet."
        >
          This page checks again every few seconds.
        </Banner>
      );
    case "UNKNOWN":
      return (
        <Banner
          tone="amber"
          live="assertive"
          title="We cannot verify the current payment status. Do not pay again until you check the transaction."
        />
      );
  }
  if (!i.payable)
    return (
      <Banner
        tone="neutral"
        title="Preparing payment contracts on your selected networks. The link is not ready yet."
      />
    );
  return <PayPanel invoice={i} publicId={publicId} saved={saved} onSaved={onSaved} />;
}

function PayPanel({
  invoice: i,
  publicId,
  saved,
  onSaved,
}: {
  invoice: PublicInvoice;
  publicId: string;
  saved: Saved | null;
  onSaved(s: Saved | null): void;
}) {
  const { address, isConnected } = useAccount();
  const walletChain = useChainId();
  const qc = useQueryClient();
  const sendTx = useWalletTx();
  const due = BigInt(i.amountRaw);
  const [chainId, setChainId] = useState<number>(saved?.chainId ?? i.chainOptions[0]!.chainId);
  const [amountText, setAmountText] = useState(formatUsdc(due));
  const [partialOk, setPartialOk] = useState(false);
  const [busy, setBusy] = useState<null | "approve" | "deposit">(null);
  const [message, setMessage] = useState<{
    tone: "red" | "amber" | "neutral";
    text: string;
  } | null>(null);
  const [live, setLive] = useState("");

  const opt = i.chainOptions.find((o) => o.chainId === chainId)!;
  const amount = useMemo(() => parseUsdc(amountText), [amountText]);
  const amountErr =
    amount === null || amount < 1n || amount > MAX_DEPOSIT_RAW
      ? "Enter a USDC amount from 0.000001 to 100,000 with no more than six decimal places."
      : null;
  const edited = amount !== null && amount !== due;
  const partial = amount !== null && amount < due;
  const excess = amount !== null && amount > due;

  const native = useBalance({
    address,
    chainId: chainId as 84532 | 1301,
    query: { enabled: isConnected },
  });
  const prep = useQuery({
    queryKey: ["pay-prep", publicId, chainId, address, amount?.toString()],
    enabled: isConnected && !!address && amount !== null && !amountErr && walletChain === chainId,
    queryFn: async () =>
      (
        await api<Prepared>("POST", `/public/invoices/${publicId}/payment-transaction`, {
          body: { chainId, payer: address, amountRaw: amount!.toString() },
        })
      ).data,
    staleTime: 0,
    retry: false,
  });
  const p = prep.data;
  const lowToken = p?.warnings.includes("INSUFFICIENT_TOKEN_BALANCE");
  const lowGas = native.data ? native.data.value === 0n : false;

  const canContinue =
    (!partial || partialOk) && !amountErr && !lowToken && !lowGas && !!p && busy === null;

  async function run() {
    if (!p || !address) return;
    setMessage(null);
    try {
      const current = p;
      if (current.needsApproval) {
        const step = current.steps.find((s) => s.type === "approve")!;
        setBusy("approve");
        setLive("Waiting for approval confirmation.");
        const r = await sendTx({ chainId, to: step.to, data: step.data });
        if (r.status !== "success") throw new Error("The approval was reverted.");
        // The approval is its own confirmed step. The payer then chooses to sign the deposit. The
        // payment is prepared from a public RPC that can lag the receipt by a few blocks, so keep
        // asking until the new allowance is visible instead of offering a second approval.
        setLive("Approval confirmed. Waiting for the network to show the new allowance.");
        let ready = false;
        for (let attempt = 0; attempt < 60 && !ready; attempt++) {
          const fresh = await prep.refetch();
          ready = !!fresh.data && !fresh.data.needsApproval;
          if (!ready) await new Promise((res) => setTimeout(res, 2_000));
        }
        await qc.invalidateQueries({ queryKey: ["pay-prep"] });
        setMessage(
          ready
            ? { tone: "neutral", text: "Approval confirmed. Now sign the deposit." }
            : {
                tone: "amber",
                text: "Approval confirmed, but the network has not shown it yet. Wait a moment and reload before approving again.",
              },
        );
        setLive("");
        return;
      }
      const dep = current.steps.find((s) => s.type === "deposit")!;
      if (dep.simulated === "FAILED") {
        setMessage({
          tone: "red",
          text: "The network says this deposit would fail right now, so nothing was sent. Check the amount and try again in a moment.",
        });
        return;
      }
      setBusy("deposit");
      setLive("Deposit submitted. Waiting for the network to include it.");
      let sentHash: string | undefined;
      const r = await sendTx({ chainId, to: dep.to, data: dep.data }, (hash) => {
        sentHash = hash;
        onSaved({ chainId, txHash: hash });
      });
      if (r.status !== "success") {
        onSaved(null);
        setMessage({
          tone: "red",
          text: "The deposit transaction failed on the network. No funds were moved. You can try again.",
        });
        return;
      }
      const log = r.logs.find(
        (l) =>
          l.address.toLowerCase() === opt.escrow.toLowerCase() &&
          l.topics[0] === DEPOSIT_RECEIVED_TOPIC,
      );
      const depositId = log?.topics[2];
      onSaved({ chainId, txHash: sentHash ?? r.hash, depositId: depositId ?? undefined });
    } catch (e) {
      const d = describeWalletError(e, chainId);
      setMessage({ tone: d.rejected ? "neutral" : d.unknown ? "amber" : "red", text: d.message });
    } finally {
      setBusy(null);
    }
  }

  if (saved?.depositId) {
    return (
      <Banner tone="neutral" title="Your deposit is recorded below.">
        You do not need to pay again. To make another deposit, clear this record first.
        <div className="mt-2">
          <Button variant="secondary" onClick={() => onSaved(null)}>
            Start a new payment
          </Button>
        </div>
      </Banner>
    );
  }
  if (saved?.txHash) return null;

  return (
    <Card>
      <h2 className="text-lg font-semibold">Choose the network where you hold USDC.</h2>
      <fieldset className="mt-3">
        <legend className="sr-only">Network</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {i.chainOptions.map((o) => (
            <label
              key={o.chainId}
              className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border px-4 py-3 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-green ${chainId === o.chainId ? "border-ink-2 bg-raised" : "border-line-strong bg-surface"}`}
            >
              <input
                type="radio"
                name="network"
                className="size-5 accent-green"
                checked={chainId === o.chainId}
                onChange={() => {
                  setChainId(o.chainId);
                  setMessage(null);
                }}
              />
              <span>
                <span className="font-medium">{o.name}</span>
                <span className="block text-sm text-ink-2">
                  Testnet. Pay in USDC, fees in {o.nativeSymbol}.
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-5 max-w-sm">
        <Field
          label="Deposit amount (USDC)"
          error={amountErr}
          hint={
            edited
              ? undefined
              : "Exactly the amount due. Change it only if you intend to pay a different amount."
          }
        >
          {(f) => (
            <Input
              inputMode="decimal"
              value={amountText}
              onChange={(e) => {
                setAmountText(e.target.value);
                setPartialOk(false);
              }}
              {...f}
            />
          )}
        </Field>
      </div>

      {partial ? (
        <div className="mt-4 space-y-3">
          <Banner
            tone="amber"
            title="This amount is less than the invoice total. It will be returned in full; partial payments are not combined."
            live="polite"
          />
          <Button variant="secondary" disabled={partialOk} onClick={() => setPartialOk(true)}>
            Continue with partial deposit
          </Button>
        </div>
      ) : null}
      {excess && amount !== null ? (
        <div className="mt-4">
          <Banner
            tone="amber"
            title={`You are depositing ${usdc(amount)}. If accepted, ${usdc(due)} will settle the invoice and ${usdc(amount - due)} will be returned. If not accepted, all ${usdc(amount)} will be returned.`}
          />
        </div>
      ) : null}

      <div className="mt-6 space-y-4">
        {!isConnected ? (
          <>
            <p className="font-medium">Connect a wallet to pay.</p>
            <ConnectOptions />
          </>
        ) : walletChain !== chainId ? (
          <SwitchNetwork chainId={chainId} />
        ) : (
          <>
            <dl className="grid gap-3 text-[15px] sm:grid-cols-2">
              <Item k="Paying from">
                <HashText value={address!} chainId={chainId} kind="address" />
              </Item>
              <Item k="Network fee balance">
                {native.data
                  ? `${Number(formatEther(native.data.value)).toFixed(5)} ${opt.nativeSymbol}`
                  : "Checking"}
              </Item>
              <Item k="USDC balance">
                {p ? usdc(p.balanceRaw) : prep.isError ? "Unavailable" : "Checking"}
              </Item>
              <Item k="Existing allowance">{p ? usdc(p.allowanceRaw) : "Checking"}</Item>
            </dl>
            {lowToken && amount !== null ? (
              <Banner
                tone="amber"
                title={`You need ${usdc(amount)} on ${chainLabel(chainId)}.`}
                action={
                  <a
                    className="inline-flex min-h-11 items-center font-medium text-green underline underline-offset-4"
                    href={i.faucets.circleUsdc}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Get testnet tokens<span className="sr-only"> (opens in a new tab)</span>
                  </a>
                }
              />
            ) : null}
            {lowGas ? (
              <Banner tone="amber" title={`You need ${opt.nativeSymbol} for network fees.`}>
                Fund this wallet with testnet {opt.nativeSymbol} on {chainLabel(chainId)}, then try
                again.
              </Banner>
            ) : null}
            {prep.isError ? (
              <ErrorBlock
                message={
                  prep.error instanceof ApiError
                    ? prep.error.message
                    : "We could not prepare this payment."
                }
                requestId={prep.error instanceof ApiError ? prep.error.requestId : undefined}
                onRetry={() => void prep.refetch()}
              />
            ) : null}
            {p?.steps.find((s) => s.type === "deposit")?.simulated === "FAILED" ? (
              <Banner
                tone="red"
                live="assertive"
                title="The network says this deposit would fail right now."
              >
                {p.steps.find((s) => s.type === "deposit")?.simulationNote}
              </Banner>
            ) : null}
            {message ? <Banner tone={message.tone} live="assertive" title={message.text} /> : null}
            <Button
              className="w-full sm:w-auto"
              loading={busy !== null}
              disabled={!canContinue}
              onClick={() => void run()}
            >
              {busy === "approve"
                ? "Waiting for approval confirmation."
                : busy === "deposit"
                  ? "Waiting for the network to include it."
                  : amount === null || amountErr
                    ? "Enter an amount"
                    : p?.needsApproval
                      ? `Approve ${usdc(amount)}`
                      : `Deposit ${usdc(amount)}`}
            </Button>
            {p?.needsApproval ? (
              <p className="text-sm text-ink-2">
                Step 1 of 2. You approve exactly {usdc(amount ?? 0n)}, never an unlimited amount.
                Then you sign the deposit.
              </p>
            ) : null}
            <p className="text-sm text-ink-2">
              Your funds will be held until the settlement coordinator decides.
            </p>
            <span role="status" className="sr-only">
              {live}
            </span>
          </>
        )}
      </div>
    </Card>
  );
}

/** A submitted transaction without a known deposit id: reconcile by hash, never assume success. */
function PendingTx({
  publicId,
  saved,
  onFound,
  onClear,
}: {
  publicId: string;
  saved: Saved;
  onFound(depositId: string): void;
  onClear(): void;
}) {
  const q = useQuery({
    queryKey: ["tx-hint", publicId, saved.txHash],
    queryFn: async () =>
      (
        await api<{
          onChain: "FOUND" | "NOT_FOUND" | "REVERTED" | "NOT_FOR_THIS_INVOICE";
          indexed: boolean;
          depositId: string | null;
        }>("POST", `/public/invoices/${publicId}/transaction-hint`, {
          body: { chainId: saved.chainId, txHash: saved.txHash },
        })
      ).data,
    retry: false,
    // Keep polling while the transaction is not yet found. After an error, wait as long as the server
    // asks (Retry-After) so a rate-limited page backs off instead of spending its budget.
    refetchInterval: (query) => {
      const err = query.state.error;
      if (err) {
        const after = err instanceof ApiError ? (err.body.retryAfterSeconds ?? 0) : 0;
        return Math.max(4000, after * 1000);
      }
      return query.state.data?.onChain === "NOT_FOUND" || !query.state.data ? 4000 : false;
    },
  });
  const r = q.data;
  const unavailable = q.isError && !(r && r.onChain !== "NOT_FOUND");
  useEffect(() => {
    if (r?.onChain === "FOUND" && r.depositId) onFound(r.depositId);
  }, [r, onFound]);
  return (
    <Card>
      <h2 className="text-lg font-semibold">Your transaction</h2>
      {unavailable ? (
        <Banner
          tone="amber"
          live="polite"
          title="Status is temporarily unavailable. We will check again shortly."
        >
          This does not mean the deposit failed. Do not send a second deposit; check your wallet or
          the explorer link below.
        </Banner>
      ) : !r ? (
        <p className="mt-2">Deposit submitted. Waiting for the network to include it.</p>
      ) : r.onChain === "NOT_FOUND" ? (
        <p className="mt-2">
          Deposit submitted. Waiting for the network to include it. We cannot confirm this
          transaction yet. Check your wallet or explorer before trying again.
        </p>
      ) : r.onChain === "REVERTED" ? (
        <Banner
          tone="red"
          live="assertive"
          title="The deposit transaction failed on the network. No funds were moved."
        />
      ) : r.onChain === "NOT_FOR_THIS_INVOICE" ? (
        <Banner
          tone="amber"
          live="assertive"
          title="That transaction is not a deposit for this invoice."
        />
      ) : (
        <p className="mt-2">Deposit received in escrow. Waiting for Reactive to decide.</p>
      )}
      <p className="mt-3 text-sm">
        <span className="text-ink-3">Transaction </span>
        <HashText value={saved.txHash!} chainId={saved.chainId} />
      </p>
      <div className="mt-3">
        <Button variant="secondary" onClick={onClear}>
          Forget this transaction
        </Button>
      </div>
    </Card>
  );
}
