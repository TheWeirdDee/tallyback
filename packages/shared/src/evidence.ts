import { z } from "zod";

const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const iso = z.string().datetime();

export const evidenceStepSchema = z.object({
  /** What happened, e.g. "Payer A deposit on Base Sepolia". */
  label: z.string().min(1),
  role: z.enum([
    "register",
    "prepare",
    "open",
    "deposit",
    "decision",
    "callback_request",
    "destination",
    "ack",
    "cancel",
    "expire",
    "recovery",
    "funding",
    "other",
  ]),
  chainId: z.number().int().positive(),
  txHash: hash,
  blockNumber: z.string().regex(/^\d+$/),
  blockHash: hash,
  logIndex: z.number().int().nonnegative().nullable(),
  blockTimestamp: iso,
  /** Decoded event name for the log this step is about, when there is one. */
  event: z.string().nullable(),
  /** Raw decoded event fields as emitted. */
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).nullable(),
  finality: z.enum(["included", "safe", "finalized", "unknown"]),
});

export const evidenceRunSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().regex(/^[A-Za-z0-9_.-]{3,80}$/),
  scenario: z.enum([
    "normal-base",
    "normal-unichain",
    "competing-deposits",
    "partial-then-exact",
    "excess",
    "expiry",
    "cancel",
    "callback-recovery",
    "reemit-replay",
    "backend-offline",
  ]),
  /** live-testnet = real Reactive Lasna and Sepolia chains. isolated-test = local harness, never live evidence. */
  kind: z.enum(["live-testnet", "isolated-test"]),
  commitSha: z.string().regex(/^[0-9a-f]{40}$/),
  deploymentId: z.string(),
  startedAt: iso,
  endedAt: iso.nullable(),
  status: z.enum(["passed", "failed", "incomplete"]),
  chainIds: z.array(z.number().int()),
  invoiceId: hash,
  depositIds: z.array(hash),
  amountRaw: z.string().regex(/^\d+$/),
  token: z.object({ symbol: z.literal("USDC"), decimals: z.literal(6) }),
  /** Plain-language conditions: who paid what where, whether the API/worker were stopped, etc. */
  conditions: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  steps: z.array(evidenceStepSchema),
  balances: z.object({
    before: z.record(z.string(), z.string()),
    after: z.record(z.string(), z.string()),
  }),
  /** Expected vs observed allocations: the verifier recomputes these from the chain. */
  expected: z.object({
    merchantReceivedRaw: z.record(z.string(), z.string()),
    refundedRaw: z.record(z.string(), z.string()),
    winnerDepositId: hash.nullable(),
  }),
  measurements: z.object({
    method: z.string(),
    /** Observer-based deltas in milliseconds from one monotonic clock; null when not captured. */
    depositSubmissionToDestinationReceiptMs: z.number().nullable(),
    originReceiptToDecisionObservedMs: z.number().nullable(),
    decisionObservedToRequestObservedMs: z.number().nullable(),
    requestObservedToDestinationReceiptMs: z.number().nullable(),
    retries: z.number().int().nonnegative(),
    gas: z.array(
      z.object({
        chainId: z.number(),
        txHash: hash,
        gasUsed: z.string(),
        effectiveGasPrice: z.string().nullable(),
      }),
    ),
  }),
  failures: z.array(z.object({ step: z.string(), reason: z.string() })),
  notes: z.string().nullable(),
  /** Explorer-independent reproduction commands. */
  reproduce: z.array(z.string()),
});

export type EvidenceRun = z.infer<typeof evidenceRunSchema>;
export type EvidenceStep = z.infer<typeof evidenceStepSchema>;
export { address as _address };
