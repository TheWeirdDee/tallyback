"use client";

import { useInfiniteQuery, useQuery, type QueryKey } from "@tanstack/react-query";
import { api, ApiError, type Envelope } from "./api";

export function useGet<T>(
  key: QueryKey,
  path: string | null,
  opts: { refetchMs?: number | false; enabled?: boolean } = {},
) {
  return useQuery<Envelope<T>, ApiError>({
    queryKey: key,
    queryFn: ({ signal }) => api<T>("GET", path!, { signal }),
    enabled: path !== null && opts.enabled !== false,
    refetchInterval: opts.refetchMs === undefined ? false : opts.refetchMs,
    // Background polling must not flash loading states.
    placeholderData: (prev) => prev,
  });
}

/** Cursor pagination: "Load more" keeps a stable (created_at, id) order. */
export function usePaged<T>(
  key: QueryKey,
  base: string | null,
  params: Record<string, string | undefined> = {},
) {
  return useInfiniteQuery<
    Envelope<T[]>,
    ApiError,
    { pages: Envelope<T[]>[] },
    QueryKey,
    string | undefined
  >({
    queryKey: [...key, params],
    initialPageParam: undefined,
    enabled: base !== null,
    queryFn: ({ pageParam, signal }) => {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
      q.set("limit", "25");
      if (pageParam) q.set("cursor", pageParam);
      return api<T[]>("GET", `${base}?${q.toString()}`, { signal });
    },
    getNextPageParam: (last) => (last.meta.nextCursor as string | undefined) ?? undefined,
  });
}

export function flatten<T>(data: { pages: Envelope<T[]>[] } | undefined): T[] {
  return data?.pages.flatMap((p) => p.data) ?? [];
}

export interface InvoiceRow {
  id: string;
  publicId: string;
  publicUrlPath: string;
  invoiceId: string | null;
  termsHash: string | null;
  lifecycle: "DRAFT" | "REGISTERED";
  status: string;
  payable: boolean;
  reference: string;
  title: string;
  merchant: string;
  merchantDisplayName: string | null;
  amountRaw: string;
  amountFormatted: string;
  expiresAt: string;
  chainMask: number;
  acceptedChains: number[];
  note: string | null;
  tags: string[];
  registrationTx: string | null;
  phase: number;
  phaseName: string;
  winnerDepositId: string | null;
  acceptedChainId: number | null;
  chains: {
    chainId: number;
    escrow: string;
    token: string;
    recipient: string;
    prepareState: string;
    openState: string;
    closeState: string;
  }[];
  items: {
    ordinal: number;
    label: string;
    quantity: string;
    unitAmountRaw: string;
    lineAmountRaw: string;
  }[];
  totals: {
    confirmedPrincipalRaw: string;
    refundedRaw: string;
    pendingEscrowRaw: string;
    depositCount: number;
  };
  createdAt: string;
  projectionAsOf: string | null;
}

export interface DepositRow {
  depositId: string;
  invoiceId: string;
  invoiceUuid: string | null;
  invoiceReference: string | null;
  chainId: number;
  chainName: string;
  payer: string;
  receivedRaw: string;
  receivedFormatted: string;
  depositedAt: string;
  decision: "NONE" | "ACCEPT" | "REFUND";
  reason: string;
  status: string;
  releaseAmountRaw: string;
  refundAmountRaw: string;
  releasedConfirmedRaw: string;
  refundedConfirmedRaw: string;
  winner: boolean;
  sourceTx: { hash: string; explorerUrl: string };
  decisionTx: { hash: string; explorerUrl: string } | null;
}

export interface RefundRow {
  opId: string;
  depositId: string;
  invoiceId: string;
  invoiceReference: string | null;
  chainId: number;
  chainName: string;
  amountRaw: string;
  amountFormatted: string;
  kind: "LOSING_DEPOSIT" | "EXCESS_OF_WINNER";
  reason: string;
  recipient: string;
  state: string;
  status: "PENDING" | "RETURNED" | "FAILED";
  attempts: number;
  refundTx: { hash: string; explorerUrl: string } | null;
  retryEligible: boolean;
}

export interface TimelineItem {
  at: string;
  kind: string;
  label: string;
  chainId: number;
  txHash: string;
  blockNumber: string;
  logIndex: number;
  finality: "included" | "safe" | "finalized";
  explorerUrl: string;
}

export interface HealthChain {
  chainId: number;
  name: string;
  status: "healthy" | "degraded" | "critical" | "unknown";
  reasons: string[];
  sampledAt: string | null;
  headBlock: string | null;
  headAgeSeconds: number | null;
  rpcLatencyMs: number | null;
  contract: string;
  nativeBalanceWei: string | null;
  reservesWei: string | null;
  debtWei: string | null;
  estimatedOperations: number | null;
  details: Record<string, unknown> | null;
}
export interface Health {
  overall: "healthy" | "degraded" | "critical" | "unknown";
  chains: HealthChain[];
  indexer: { lagSeconds: number | null; streams: number };
  openIncidents: number;
  deployment: { id: string; kind: string; sourceCommit: string };
  asOf: string;
}

export interface Deployment {
  kind: "testnet" | "isolated-test";
  deploymentId: string;
  sourceCommit: string;
  generatedAt: string;
  contracts: {
    role: string;
    chainId: number;
    network: string;
    address: string;
    deployTx: string;
    deployBlock: number;
    explorerAddressUrl: string;
    explorerTxUrl: string;
    verification: {
      status: string;
      verifier: string | null;
      url: string | null;
      checkedAt: string;
      note: string | null;
    };
  }[];
  limits: {
    minDurationSeconds: number;
    maxDurationSeconds: number;
    maxActiveInvoices: number;
    maxRegistrationsPerDay: number;
    maxDepositsPerInvoicePerChain: number;
    maxLiabilityRawPerChain: string;
  };
  cron: { interval: string; topic0: string };
  callbackProxies: { chainId: number; address: string }[];
  tokens: { chainId: number; address: string; symbol: string; decimals: number }[];
  compiler: { solc: string; evmVersion: string; optimizerRuns: number; viaIR: boolean };
}
