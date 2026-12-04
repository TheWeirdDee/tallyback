"use client";

import { useState } from "react";
import { encodeFunctionData, formatEther, parseEther } from "viem";
import { LASNA_ID, chainLabel } from "@tallyback/shared";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";
import {
  Badge,
  Banner,
  Button,
  Card,
  ErrorBlock,
  Field,
  HashText,
  Input,
  LoadingBlock,
  PageHeader,
} from "../../../components/ui";
import { PageTitle } from "../../../components/app-shell";
import { useGet, type Health, type HealthChain } from "../../../lib/queries";
import { useDeployment } from "../../../lib/deployment";
import { describeWalletError, useWalletTx } from "../../../lib/wallet-tx";
import { relative, secondsLabel, utc } from "../../../lib/format";

const tone = { healthy: "green", degraded: "amber", critical: "red", unknown: "neutral" } as const;
const label = {
  healthy: "Healthy",
  degraded: "Degraded",
  critical: "Critical",
  unknown: "Unknown",
} as const;

export default function HealthPage() {
  const q = useGet<Health>(["health-app"], "/public/health", { refetchMs: 15_000 });
  return (
    <>
      <PageTitle title="Reactive health" />
      <PageHeader
        title="Reactive health"
        description="Freshness, funding and debt on every network Tallyback depends on. Anything unknown is shown as unknown."
      />
      {q.isError ? (
        <ErrorBlock
          message="Live status is delayed."
          requestId={q.error.requestId}
          onRetry={() => void q.refetch()}
        />
      ) : q.isLoading || !q.data ? (
        <LoadingBlock label="Loading health" />
      ) : (
        <Content h={q.data.data} />
      )}
    </>
  );
}

function Content({ h }: { h: Health }) {
  return (
    <>
      <Banner tone={tone[h.overall]} title={`Overall: ${label[h.overall]}`} live="off">
        Updated {relative(h.asOf)}. Indexer lag:{" "}
        {h.indexer.lagSeconds === null ? "Unknown" : secondsLabel(h.indexer.lagSeconds)}. Open
        incidents: {h.openIncidents}.
      </Banner>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {h.chains.map((c) => (
          <ChainCard key={c.chainId} c={c} />
        ))}
      </div>
    </>
  );
}

function ChainCard({ c }: { c: HealthChain }) {
  const { coordinator, escrow } = useDeployment();
  const sendTx = useWalletTx();
  const [amount, setAmount] = useState("");
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<"fund" | "debt" | null>(null);
  const target = c.chainId === LASNA_ID ? coordinator : escrow(c.chainId);
  const symbol = c.chainId === LASNA_ID ? "lREACT" : "ETH";
  const debt = c.debtWei ? BigInt(c.debtWei) : 0n;

  async function run(kind: "fund" | "debt") {
    if (!target) return;
    setBusy(kind);
    setMsg(null);
    try {
      let value: string | undefined;
      if (kind === "fund") {
        try {
          const parsed = parseEther(amount);
          if (parsed <= 0n) throw new Error("Amount must be positive");
          value = parsed.toString();
        } catch {
          setMsg({ kind: "error", text: `Enter an amount in ${symbol}, for example 0.1.` });
          return;
        }
      }
      const data =
        kind === "debt"
          ? encodeFunctionData({ abi: invoiceCoordinatorAbi, functionName: "coverDebt" })
          : "0x";
      const r = await sendTx({ chainId: c.chainId, to: target, data, value });
      setMsg(
        r.status === "success"
          ? {
              kind: "ok",
              text:
                kind === "fund"
                  ? `Sent ${amount} ${symbol} to the contract. Balances refresh shortly.`
                  : "Debt payment sent. Balances refresh shortly.",
            }
          : { kind: "error", text: "The transaction was rejected by the network." },
      );
    } catch (e) {
      setMsg({ kind: "error", text: describeWalletError(e, c.chainId).message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card as="article">
      <div className="flex items-start justify-between gap-2">
        <h2 className="text-lg font-semibold">{chainLabel(c.chainId)}</h2>
        <Badge tone={tone[c.status]}>{label[c.status]}</Badge>
      </div>
      {c.reasons.length > 0 ? (
        <ul className="mt-2 list-disc space-y-1 pl-5 text-[15px] text-ink-2">
          {c.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      ) : null}
      <dl className="mt-4 space-y-3 text-[15px]">
        <Row k="Contract">
          {c.contract ? (
            <HashText value={c.contract} chainId={c.chainId} kind="address" />
          ) : (
            "Unknown"
          )}
        </Row>
        <Row k="Latest block">
          {c.headBlock ?? "Unknown"}
          {c.headAgeSeconds !== null ? ` (${secondsLabel(c.headAgeSeconds)} ago)` : ""}
        </Row>
        <Row k="RPC latency">{c.rpcLatencyMs !== null ? `${c.rpcLatencyMs} ms` : "Unknown"}</Row>
        <Row k={`Contract balance`}>
          {c.nativeBalanceWei ? `${formatEther(BigInt(c.nativeBalanceWei))} ${symbol}` : "Unknown"}
        </Row>
        {c.reservesWei !== null ? (
          <Row k="Reserves held by the Reactive system">
            {formatEther(BigInt(c.reservesWei))} {symbol}
          </Row>
        ) : null}
        <Row k="Debt">{c.debtWei !== null ? `${formatEther(debt)} ${symbol}` : "Unknown"}</Row>
        {c.estimatedOperations !== null ? (
          <Row k="Estimated operations covered">{c.estimatedOperations}</Row>
        ) : null}
        <Row k="Sampled">{c.sampledAt ? relative(c.sampledAt) : "Never"}</Row>
        {c.chainId === LASNA_ID ? (
          <>
            <Row k="Event subscriptions">
              {c.details?.subscriptions === "confirmed"
                ? "Confirmed"
                : c.details?.subscriptions === "missing"
                  ? "Missing"
                  : "Unknown"}
            </Row>
            <Row k="Automatic wakeups">
              {c.details?.cronEnabled === true
                ? "Enabled"
                : c.details?.cronEnabled === false && typeof c.details?.keeperAddress === "string"
                  ? "Keeper. processDue is called when work is due"
                  : c.details?.cronEnabled === false
                    ? "Off. Retries and closes require processDue"
                    : "Unknown"}
            </Row>
            {typeof c.details?.keeperAddress === "string" ? (
              <Row k="Keeper wallet">
                <span className="mono">{c.details.keeperAddress}</span>
                {typeof c.details?.keeperBalanceWei === "string"
                  ? ` · ${(Number(BigInt(c.details.keeperBalanceWei) / 10n ** 12n) / 1e6).toFixed(3)} lREACT`
                  : ""}
              </Row>
            ) : null}
            <Row k="Last confirmed wakeup">
              {typeof c.details?.lastCronAt === "number" && c.details.lastCronAt > 0
                ? utc(new Date(c.details.lastCronAt * 1000))
                : "No confirmed wakeup"}
            </Row>
            <Row k="Queued retries">{String(c.details?.retryQueue ?? "Unknown")}</Row>
            <Row k="Invoices awaiting scheduled processing">
              {String(c.details?.expiryQueue ?? "Unknown")}
            </Row>
          </>
        ) : null}
      </dl>
      {target ? (
        <div className="mt-5 space-y-3 border-t border-line pt-4">
          <Field
            label={`Fund this contract (${symbol})`}
            hint="Your wallet signs this transfer. Funds go straight to the contract."
          >
            {(p) => (
              <Input
                inputMode="decimal"
                placeholder="0.1"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                {...p}
              />
            )}
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              loading={busy === "fund"}
              disabled={busy !== null || amount === ""}
              onClick={() => void run("fund")}
            >
              Fund contract
            </Button>
            {debt > 0n ? (
              <Button
                variant="secondary"
                loading={busy === "debt"}
                disabled={busy !== null}
                onClick={() => void run("debt")}
              >
                Cover debt
              </Button>
            ) : null}
          </div>
          {msg ? (
            <p
              role={msg.kind === "error" ? "alert" : "status"}
              className={`text-sm ${msg.kind === "error" ? "font-medium text-red" : "text-ink-2"}`}
            >
              {msg.text}
            </p>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-sm text-ink-3">{k}</dt>
      <dd className="mt-0.5 break-hash">{children}</dd>
    </div>
  );
}
