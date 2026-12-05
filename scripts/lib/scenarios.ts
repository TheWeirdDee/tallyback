/**
 * Scenario library: drives the deployed contracts directly over RPC, with no Tallyback API, worker or
 * database involved, and records what the chains actually did.
 *
 * The same code runs in two places:
 *  - against the public testnets (`pnpm smoke:live`), producing `live-testnet` evidence, and
 *  - against the isolated local harness (tests and `pnpm smoke:local`), producing `isolated-test`
 *    records that are never presented as evidence about the public networks.
 *
 * Nothing here fabricates data. Every step in a record is re-read from a receipt or a log, and a run is
 * "passed" only when balances read from the chain match the expected allocation.
 */
import {
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  decodeEventLog,
  encodePacked,
  keccak256,
  parseAbi,
  parseAbiItem,
  toHex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  type DeploymentManifest,
  type EvidenceRun,
  type EvidenceStep,
  PAYMENT_CHAINS,
  LASNA_ID,
  chainLabel,
  computeInvoiceId,
} from "@tallyback/shared";
import { erc20Abi, invoiceCoordinatorAbi, invoiceEscrowAbi } from "@tallyback/shared/abi";
import { getLogsChunked } from "./live";

export type ScenarioName = EvidenceRun["scenario"];
export const ALL_SCENARIOS: ScenarioName[] = [
  "normal-base",
  "normal-unichain",
  "competing-deposits",
  "partial-then-exact",
  "excess",
  "expiry",
  "cancel",
  "reemit-replay",
  "backend-offline",
  "callback-recovery",
];

export interface ChainClients {
  pub: PublicClient;
  wallet(account: Account): WalletClient;
}

export interface Rig {
  kind: "live-testnet" | "isolated-test";
  manifest: DeploymentManifest;
  commitSha: string;
  clients: Record<number, ChainClients>;
  merchant: Account;
  payerA: Account;
  payerB: Account;
  /** Anyone-can-call account for permissionless actions (retry, expire). */
  caller: Account;
  /**
   * Live only: the coordinator owner or operator. `callback-recovery` uses it to induce one real delivery
   * failure (a Release callback gas limit below the proxy overhead) and to restore the limit afterwards.
   */
  admin?: Account;
  /**
   * `fresh` (default): every run pays a new, never-used receiving address, so balances start at zero.
   * `merchant`: runs pay the merchant wallet and return what it received to payer A afterwards, so a long
   * campaign does not consume the payers' test USDC. Balance checks are relative to the start of the run.
   */
  recipientMode?: "fresh" | "merchant";
  /**
   * Live races: which deposit is broadcast first. "base" (default) starts both together, Base first;
   * "unichain" broadcasts the Unichain deposit and sends Base as soon as that hash returns. The order is
   * written to the record's conditions, so it is disclosed rather than a hidden selector.
   */
  raceFirst?: "base" | "unichain";
  /** Shortest invoice duration the deployed coordinator accepts. */
  minDurationSeconds: number;
  /** Harness only: move every chain's clock forward. Live runs wait in real time instead. */
  advanceTime?(seconds: number): Promise<void>;
  /** Harness only: hold the simulated observer or delivery to reproduce a delivery failure. */
  hold?: { observe(on: boolean): void; deliver(on: boolean): void };
  /** Harness only: emit one cron wakeup, as Reactive's cron system would on the live network. */
  pump?(): Promise<void>;
  pollMs: number;
  /** Per-wait ceiling. Live Reactive transport can take minutes. */
  timeoutMs: number;
  log(message: string): void;
}

const USDC = 1_000_000n;
const ZERO = "0x0000000000000000000000000000000000000000" as const;
const coordinatorAddr = (r: Rig) => r.manifest.lasna.coordinator.address as Address;
const escrowOf = (r: Rig, chainId: number) =>
  (chainId === PAYMENT_CHAINS[0].id ? r.manifest.base : r.manifest.unichain).escrow
    .address as Address;
const tokenOf = (chainId: number) => PAYMENT_CHAINS.find((c) => c.id === chainId)!.usdc;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------------------------------------- */
/* Context                                                                                          */
/* ---------------------------------------------------------------------------------------------- */

interface Marks {
  depositSubmitted?: number;
  originObserved?: number;
  decisionObserved?: number;
  requestObserved?: number;
  destinationObserved?: number;
}

interface Ctx {
  rig: Rig;
  conditions: Record<string, string | number | boolean>;
  marks: Marks;
  /** Extra steps for actions that emit no event of their own (approvals, cancels). */
  actions: { chainId: number; hash: Hex; label: string; role: EvidenceStep["role"] }[];
  retries: number;
  invoiceId: Hex;
  depositIds: Hex[];
  amountRaw: bigint;
  recipients: Record<number, Address>;
  watched: Map<number, Address[]>;
  expectedMerchant: Record<string, bigint>;
  expectedRefunded: Record<string, bigint>;
  winnerDepositId: Hex | null;
  watch: { before: Record<string, bigint> };
  startBlocks: Record<number, bigint>;
  notes: string[];
  failures: { step: string; reason: string }[];
}

async function until<T>(
  rig: Rig,
  what: string,
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = rig.timeoutMs,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await rig.pump?.();
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline)
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${what}`);
    await sleep(rig.pollMs);
  }
}

async function write(
  ctx: Ctx,
  chainId: number,
  account: Account,
  req: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    gas?: bigint;
  },
  label: string,
  role: EvidenceStep["role"],
): Promise<{ hash: Hex; blockNumber: bigint }> {
  const c = ctx.rig.clients[chainId]!;
  const w = c.wallet(account);
  const hash = await w.writeContract({
    account,
    chain: w.chain,
    address: req.address,
    abi: req.abi as never,
    functionName: req.functionName as never,
    args: req.args as never,
    ...(req.gas ? { gas: req.gas } : {}),
  });
  const receipt = await c.pub.waitForTransactionReceipt({ hash, timeout: ctx.rig.timeoutMs });
  if (receipt.status !== "success") throw new Error(`${label}: transaction reverted (${hash})`);
  ctx.actions.push({ chainId, hash, label, role });
  return { hash, blockNumber: receipt.blockNumber };
}

async function usdcBalance(rig: Rig, chainId: number, who: Address): Promise<bigint> {
  return (await rig.clients[chainId]!.pub.readContract({
    address: tokenOf(chainId),
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [who],
  })) as bigint;
}

const key = (chainId: number, who: Address) => `${chainId}:${who.toLowerCase()}`;

async function snapshotBalances(ctx: Ctx): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  for (const c of PAYMENT_CHAINS) {
    const who: Address[] = [
      ctx.recipients[c.id]!,
      ctx.rig.payerA.address,
      ctx.rig.payerB.address,
      escrowOf(ctx.rig, c.id),
    ];
    for (const a of who) out[key(c.id, a)] = await usdcBalance(ctx.rig, c.id, a);
  }
  return out;
}

/* ---------------------------------------------------------------------------------------------- */
/* Protocol actions                                                                                  */
/* ---------------------------------------------------------------------------------------------- */

async function registerOpen(
  ctx: Ctx,
  opts: { amountRaw: bigint; durationSeconds: number; mask: number },
): Promise<void> {
  const { rig } = ctx;
  const salt = keccak256(toHex(`${Date.now()}-${Math.random()}-${rig.commitSha}`));
  // Deadlines are measured on the coordinator's own clock, which is what it checks them against.
  const chainNow = (await rig.clients[LASNA_ID]!.pub.getBlock()).timestamp;
  const terms = {
    merchant: rig.merchant.address,
    salt,
    amount: opts.amountRaw,
    expiresAt: chainNow + BigInt(opts.durationSeconds),
    chainMask: opts.mask,
    baseRecipient: opts.mask & 1 ? ctx.recipients[PAYMENT_CHAINS[0].id]! : ZERO,
    unichainRecipient: opts.mask & 2 ? ctx.recipients[PAYMENT_CHAINS[1].id]! : ZERO,
    metadataHash: keccak256(encodePacked(["string"], ["tallyback-scenario"])),
  };
  ctx.invoiceId = computeInvoiceId({
    coordinator: coordinatorAddr(rig),
    merchant: terms.merchant,
    salt,
  });
  ctx.amountRaw = opts.amountRaw;
  await write(
    ctx,
    LASNA_ID,
    rig.merchant,
    {
      address: coordinatorAddr(rig),
      abi: invoiceCoordinatorAbi,
      functionName: "registerInvoice",
      args: [terms],
    },
    "Merchant registers the invoice",
    "register",
  );
  rig.log(`registered ${ctx.invoiceId.slice(0, 12)}...`);
  const lasna = rig.clients[LASNA_ID]!.pub;
  await until(rig, "the invoice to open on every selected network", async () => {
    const v = (await lasna.readContract({
      address: coordinatorAddr(rig),
      abi: invoiceCoordinatorAbi,
      functionName: "getInvoice",
      args: [ctx.invoiceId],
    })) as { phase: number; openAckMask: number };
    return v.phase === 2 && (v.openAckMask & opts.mask) === opts.mask ? v : null;
  });
  rig.log("invoice open on both selected networks");
}

async function invoiceView(ctx: Ctx) {
  return (await ctx.rig.clients[LASNA_ID]!.pub.readContract({
    address: coordinatorAddr(ctx.rig),
    abi: invoiceCoordinatorAbi,
    functionName: "getInvoice",
    args: [ctx.invoiceId],
  })) as {
    termsHash: Hex;
    phase: number;
    winnerDepositId: Hex;
    acceptedChainId: bigint;
  };
}

/** Exact-amount approval, then the deposit. Returns the deposit id read from the escrow's own event. */
async function deposit(
  ctx: Ctx,
  chainId: number,
  payer: Account,
  amountRaw: bigint,
  label: string,
  opts: { markStart?: boolean } = {},
): Promise<{ depositId: Hex; hash: Hex }> {
  const { rig } = ctx;
  const escrow = escrowOf(rig, chainId);
  const th = (await invoiceView(ctx)).termsHash;
  const allowance = (await rig.clients[chainId]!.pub.readContract({
    address: tokenOf(chainId),
    abi: erc20Abi,
    functionName: "allowance",
    args: [payer.address, escrow],
  })) as bigint;
  if (allowance < amountRaw) {
    await write(
      ctx,
      chainId,
      payer,
      {
        address: tokenOf(chainId),
        abi: erc20Abi,
        functionName: "approve",
        args: [escrow, amountRaw],
      },
      `${label}: approve exactly ${amountRaw} base units`,
      "other",
    );
  }
  if (opts.markStart) ctx.marks.depositSubmitted = performance.now();
  const w = rig.clients[chainId]!.wallet(payer);
  const hash = await w.writeContract({
    account: payer,
    chain: w.chain,
    address: escrow,
    abi: invoiceEscrowAbi,
    functionName: "deposit",
    args: [ctx.invoiceId, amountRaw, th],
    gas: 1_200_000n,
  });
  const receipt = await rig.clients[chainId]!.pub.waitForTransactionReceipt({
    hash,
    timeout: rig.timeoutMs,
  });
  if (opts.markStart) ctx.marks.originObserved = performance.now();
  if (receipt.status !== "success") throw new Error(`${label}: deposit reverted (${hash})`);
  let depositId: Hex | null = null;
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== escrow.toLowerCase()) continue;
    try {
      const d = decodeEventLog({
        abi: invoiceEscrowAbi,
        topics: l.topics as [Hex, ...Hex[]],
        data: l.data,
      });
      if (d.eventName === "DepositReceived") depositId = (d.args as { depositId: Hex }).depositId;
    } catch {
      /* not an escrow event */
    }
  }
  if (!depositId) throw new Error(`${label}: no DepositReceived event in the receipt`);
  ctx.depositIds.push(depositId);
  rig.log(`${label}: deposit ${depositId.slice(0, 12)}... on ${chainLabel(chainId)}`);
  return { depositId, hash };
}

interface Decision {
  decision: number;
  reason: number;
  releaseAmount: bigint;
  refundAmount: bigint;
  releaseOpId: Hex;
  refundOpId: Hex;
  originChainId: bigint;
}

async function awaitDecision(ctx: Ctx, depositId: Hex): Promise<Decision> {
  const d = await until(
    ctx.rig,
    `Reactive to decide deposit ${depositId.slice(0, 10)}...`,
    async () => {
      const v = (await ctx.rig.clients[LASNA_ID]!.pub.readContract({
        address: coordinatorAddr(ctx.rig),
        abi: invoiceCoordinatorAbi,
        functionName: "getDepositDecision",
        args: [depositId],
      })) as Decision;
      return v.decision !== 0 ? v : null;
    },
  );
  ctx.marks.decisionObserved ??= performance.now();
  return d;
}

async function awaitApplied(
  ctx: Ctx,
  chainId: number,
  opId: Hex,
): Promise<{ amount: bigint; recipient: Address; result: number }> {
  const r = await until(
    ctx.rig,
    `operation ${opId.slice(0, 10)}... to be applied on ${chainLabel(chainId)}`,
    async () => {
      const v = (await ctx.rig.clients[chainId]!.pub.readContract({
        address: escrowOf(ctx.rig, chainId),
        abi: invoiceEscrowAbi,
        functionName: "getOperationResult",
        args: [opId],
      })) as { done: boolean; result: number; amount: bigint; recipient: Address };
      return v.done ? v : null;
    },
  );
  ctx.marks.destinationObserved ??= performance.now();
  return r;
}

async function awaitAck(ctx: Ctx, opId: Hex): Promise<void> {
  await until(ctx.rig, `Reactive to acknowledge ${opId.slice(0, 10)}...`, async () => {
    const v = (await ctx.rig.clients[LASNA_ID]!.pub.readContract({
      address: coordinatorAddr(ctx.rig),
      abi: invoiceCoordinatorAbi,
      functionName: "getOperation",
      args: [opId],
    })) as { state: number };
    return v.state === 3 ? true : null; // Acked
  });
}

/** Settles one deposit: waits for the decision, its operations, and their acknowledgements. */
async function settle(ctx: Ctx, depositId: Hex, chainId: number): Promise<Decision> {
  const d = await awaitDecision(ctx, depositId);
  // The first request to the destination is observed as the operation's attempt counter on Reactive.
  const first = d.releaseAmount > 0n ? d.releaseOpId : d.refundOpId;
  await until(ctx.rig, `Reactive to request operation ${first.slice(0, 10)}...`, async () => {
    const op = (await ctx.rig.clients[LASNA_ID]!.pub.readContract({
      address: coordinatorAddr(ctx.rig),
      abi: invoiceCoordinatorAbi,
      functionName: "getOperation",
      args: [first],
    })) as { attempts: number };
    return op.attempts >= 1 ? true : null;
  });
  ctx.marks.requestObserved ??= performance.now();
  const waitOps: Promise<unknown>[] = [];
  if (d.releaseAmount > 0n)
    waitOps.push(
      awaitApplied(ctx, chainId, d.releaseOpId).then(() => awaitAck(ctx, d.releaseOpId)),
    );
  if (d.refundAmount > 0n)
    waitOps.push(awaitApplied(ctx, chainId, d.refundOpId).then(() => awaitAck(ctx, d.refundOpId)));
  await Promise.all(waitOps);
  return d;
}

function expect(
  ctx: Ctx,
  kind: "merchant" | "refund",
  chainId: number,
  who: Address,
  amount: bigint,
): void {
  const bucket = kind === "merchant" ? ctx.expectedMerchant : ctx.expectedRefunded;
  const k = key(chainId, who);
  bucket[k] = (bucket[k] ?? 0n) + amount;
}

/* ---------------------------------------------------------------------------------------------- */
/* Scenarios                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

type Scenario = (ctx: Ctx) => Promise<void>;
const base = PAYMENT_CHAINS[0].id;
const uni = PAYMENT_CHAINS[1].id;

function single(chainId: number): Scenario {
  return async (ctx) => {
    const amount = 2n * USDC;
    await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 3 });
    const { depositId } = await deposit(ctx, chainId, ctx.rig.payerA, amount, "Payer", {
      markStart: true,
    });
    const d = await settle(ctx, depositId, chainId);
    ctx.winnerDepositId = depositId;
    ctx.conditions.decision = d.decision === 1 ? "accepted" : "refused";
    expect(ctx, "merchant", chainId, ctx.recipients[chainId]!, amount);
  };
}

const competing: Scenario = async (ctx) => {
  const amount = 3n * USDC;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 3 });
  // Both payers approve first, then both deposits are sent back to back so both land before Reactive decides.
  const th = (await invoiceView(ctx)).termsHash;
  for (const [chainId, payer] of [
    [base, ctx.rig.payerA],
    [uni, ctx.rig.payerB],
  ] as const) {
    const escrow = escrowOf(ctx.rig, chainId);
    await write(
      ctx,
      chainId,
      payer,
      { address: tokenOf(chainId), abi: erc20Abi, functionName: "approve", args: [escrow, amount] },
      "Payer approves exactly the invoice amount",
      "other",
    );
  }
  if (ctx.rig.hold) {
    // On the harness the observer is held until both deposits exist, so the race is genuine, not lucky.
    ctx.rig.hold.observe(true);
    ctx.rig.hold.deliver(true);
  }
  ctx.marks.depositSubmitted = performance.now();
  const broadcast = async (chainId: number, payer: Account) => {
    const w = ctx.rig.clients[chainId]!.wallet(payer);
    return w.writeContract({
      account: payer,
      chain: w.chain,
      address: escrowOf(ctx.rig, chainId),
      abi: invoiceEscrowAbi,
      functionName: "deposit",
      args: [ctx.invoiceId, amount, th],
      gas: 1_200_000n,
    });
  };
  const landed = async (chainId: number, hash: Hex) => {
    const receipt = await ctx.rig.clients[chainId]!.pub.waitForTransactionReceipt({
      hash,
      timeout: ctx.rig.timeoutMs,
    });
    if (receipt.status !== "success") throw new Error(`deposit reverted (${hash})`);
    const log = receipt.logs
      .map((l) => {
        try {
          return decodeEventLog({
            abi: invoiceEscrowAbi,
            topics: l.topics as [Hex, ...Hex[]],
            data: l.data,
          });
        } catch {
          return null;
        }
      })
      .find((e) => e?.eventName === "DepositReceived");
    return (log!.args as { depositId: Hex }).depositId;
  };
  // Per-broadcast markers, in ms from the first send: when each send started and when its RPC returned
  // the hash. These include RPC latency; they say nothing about when either deposit was included.
  const t0 = performance.now();
  const at = () => Math.round(performance.now() - t0);
  const timed = async (chainId: number, payer: Account, key: "base" | "unichain") => {
    ctx.conditions[`${key}BroadcastStartMs`] = at();
    const h = await broadcast(chainId, payer);
    ctx.conditions[`${key}HashReturnedMs`] = at();
    return h;
  };
  let ha: Hex, hb: Hex;
  if (ctx.rig.raceFirst === "unichain") {
    hb = await timed(uni, ctx.rig.payerB, "unichain");
    ha = await timed(base, ctx.rig.payerA, "base");
    ctx.conditions.broadcastOrder =
      "Unichain Sepolia first, Base Sepolia as soon as its hash returned";
  } else {
    [ha, hb] = await Promise.all([
      timed(base, ctx.rig.payerA, "base"),
      timed(uni, ctx.rig.payerB, "unichain"),
    ]);
    ctx.conditions.broadcastOrder = "both together, Base Sepolia started first";
  }
  ctx.conditions.broadcastSpreadMs = at();
  const [a, b] = await Promise.all([landed(base, ha), landed(uni, hb)]);
  ctx.marks.originObserved = performance.now();
  ctx.depositIds.push(a, b);
  if (ctx.rig.hold) {
    // Only the harness can assert this: its observer was held until both deposits existed.
    ctx.conditions.bothDepositsInEscrowBeforeDecision = true;
  } else {
    // On public testnets the script sees receipts and decisions by polling (2 s); that does not
    // establish which deposit the coordinator saw first. The decision events are the record of that.
    ctx.conditions.causalOrderAcrossChains =
      "unknown: separate chains observed by polling; the Lasna decision events record which deposit counted";
  }
  if (ctx.rig.hold) {
    ctx.rig.hold.observe(false);
    ctx.rig.hold.deliver(false);
  }
  const [da, db] = await Promise.all([settle(ctx, a, base), settle(ctx, b, uni)]);
  const winners = [da, db].filter((d) => d.decision === 1);
  if (winners.length !== 1) throw new Error(`expected exactly one winner, found ${winners.length}`);
  const [winChain, winDeposit, winPayer, loseChain, loseDeposit, losePayer, loseDec] =
    da.decision === 1
      ? [base, a, ctx.rig.payerA, uni, b, ctx.rig.payerB, db]
      : [uni, b, ctx.rig.payerB, base, a, ctx.rig.payerA, da];
  ctx.winnerDepositId = winDeposit;
  ctx.conditions.winnerNetwork = chainLabel(winChain);
  ctx.conditions.loserDepositId = loseDeposit;
  expect(ctx, "merchant", winChain, ctx.recipients[winChain]!, amount);
  expect(ctx, "refund", loseChain, losePayer.address, amount);
  void winPayer;
  if (loseDec.refundAmount !== amount) throw new Error("loser was not refunded in full");
};

const partialThenExact: Scenario = async (ctx) => {
  const amount = 3n * USDC;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 3 });
  const partial = 1n * USDC;
  const p = await deposit(ctx, base, ctx.rig.payerA, partial, "Payer A (partial)", {
    markStart: true,
  });
  const dp = await settle(ctx, p.depositId, base);
  if (dp.decision !== 2 || dp.refundAmount !== partial)
    throw new Error("partial deposit was not returned in full");
  expect(ctx, "refund", base, ctx.rig.payerA.address, partial);
  const view = await invoiceView(ctx);
  if (view.phase !== 2) throw new Error("invoice should remain open after a partial deposit");
  ctx.conditions.invoiceStillOpenAfterPartial = true;
  const e = await deposit(ctx, uni, ctx.rig.payerB, amount, "Payer B (exact)");
  const de = await settle(ctx, e.depositId, uni);
  if (de.decision !== 1) throw new Error("exact deposit was not accepted");
  ctx.winnerDepositId = e.depositId;
  expect(ctx, "merchant", uni, ctx.recipients[uni]!, amount);
};

const excess: Scenario = async (ctx) => {
  const due = 2n * USDC;
  const sent = 5n * USDC;
  await registerOpen(ctx, { amountRaw: due, durationSeconds: 3600, mask: 3 });
  const x = await deposit(ctx, base, ctx.rig.payerA, sent, "Payer (overpays)", { markStart: true });
  const d = await settle(ctx, x.depositId, base);
  if (d.decision !== 1 || d.releaseAmount !== due || d.refundAmount !== sent - due)
    throw new Error("excess was not split into release and refund");
  ctx.winnerDepositId = x.depositId;
  expect(ctx, "merchant", base, ctx.recipients[base]!, due);
  expect(ctx, "refund", base, ctx.rig.payerA.address, sent - due);
};

const cancel: Scenario = async (ctx) => {
  const amount = 2n * USDC;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 3 });
  await write(
    ctx,
    LASNA_ID,
    ctx.rig.merchant,
    {
      address: coordinatorAddr(ctx.rig),
      abi: invoiceCoordinatorAbi,
      functionName: "cancelInvoice",
      args: [ctx.invoiceId],
    },
    "Merchant cancels the unpaid invoice",
    "cancel",
  );
  await until(ctx.rig, "the invoice to be cancelled", async () =>
    (await invoiceView(ctx)).phase === 5 ? true : null,
  );
  for (const chainId of [base, uni]) {
    await until(ctx.rig, `${chainLabel(chainId)} escrow to close the invoice`, async () => {
      const v = (await ctx.rig.clients[chainId]!.pub.readContract({
        address: escrowOf(ctx.rig, chainId),
        abi: invoiceEscrowAbi,
        functionName: "getLocalInvoice",
        args: [ctx.invoiceId],
      })) as { phase: number };
      return v.phase === 3 ? true : null;
    });
  }
  // A deposit after cancellation is refused by the escrow itself, before any token moves.
  const th = (await invoiceView(ctx)).termsHash;
  let refused = false;
  try {
    await ctx.rig.clients[base]!.pub.simulateContract({
      address: escrowOf(ctx.rig, base),
      abi: invoiceEscrowAbi,
      functionName: "deposit",
      args: [ctx.invoiceId, amount, th],
      account: ctx.rig.payerA.address,
    });
  } catch {
    refused = true;
  }
  if (!refused) throw new Error("the escrow still accepts deposits after cancellation");
  ctx.conditions.depositAfterCancelRefused = true;
};

const expiry: Scenario = async (ctx) => {
  const amount = 2n * USDC;
  const duration = ctx.rig.minDurationSeconds + 5;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: duration, mask: 3 });
  if (ctx.rig.advanceTime) await ctx.rig.advanceTime(duration + 5);
  else {
    ctx.rig.log(`waiting ${duration}s of real time for the invoice to expire`);
    await sleep((duration + 5) * 1000);
  }
  await until(ctx.rig, "the invoice to be expirable", async () => {
    try {
      await write(
        ctx,
        LASNA_ID,
        ctx.rig.caller,
        {
          address: coordinatorAddr(ctx.rig),
          abi: invoiceCoordinatorAbi,
          functionName: "expireInvoice",
          args: [ctx.invoiceId],
        },
        "Anyone marks the invoice expired",
        "expire",
      );
      return true;
    } catch (e) {
      const phase = (await invoiceView(ctx)).phase;
      if (phase === 4) return true; // already expired by the cron job
      void e;
      return null;
    }
  });
  await until(ctx.rig, "the invoice to be expired", async () =>
    (await invoiceView(ctx)).phase === 4 ? true : null,
  );
  for (const chainId of [base, uni]) {
    await until(ctx.rig, `${chainLabel(chainId)} escrow to close the invoice`, async () => {
      const v = (await ctx.rig.clients[chainId]!.pub.readContract({
        address: escrowOf(ctx.rig, chainId),
        abi: invoiceEscrowAbi,
        functionName: "getLocalInvoice",
        args: [ctx.invoiceId],
      })) as { phase: number };
      return v.phase === 3 ? true : null;
    });
  }
  ctx.conditions.invoiceExpired = true;
};

const reemit: Scenario = async (ctx) => {
  const amount = 2n * USDC;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 3 });
  const x = await deposit(ctx, uni, ctx.rig.payerA, amount, "Payer", { markStart: true });
  const d = await settle(ctx, x.depositId, uni);
  ctx.winnerDepositId = x.depositId;
  expect(ctx, "merchant", uni, ctx.recipients[uni]!, amount);
  const before = await usdcBalance(ctx.rig, uni, ctx.recipients[uni]!);
  if (ctx.rig.advanceTime) await ctx.rig.advanceTime(3600);
  // Anyone can ask the escrow to repeat its stored result; it moves no tokens.
  const repeat = () =>
    write(
      ctx,
      uni,
      ctx.rig.caller,
      {
        address: escrowOf(ctx.rig, uni),
        abi: invoiceEscrowAbi,
        functionName: "reemitOperationResult",
        args: [d.releaseOpId],
      },
      "Anyone asks the escrow to repeat the release result",
      "recovery",
    );
  await until(ctx.rig, "the re-emit cooldown", async () => {
    try {
      await repeat();
      return true;
    } catch {
      return null;
    }
  });
  const after = await usdcBalance(ctx.rig, uni, ctx.recipients[uni]!);
  if (after !== before) throw new Error("re-emitting a result moved tokens");
  ctx.conditions.balanceUnchangedByReemit = true;
};

const recovery: Scenario = async (ctx) => {
  if (ctx.rig.kind === "live-testnet") return liveRecovery(ctx);
  if (!ctx.rig.hold || !ctx.rig.advanceTime) {
    throw new Error("callback-recovery on the harness needs its delivery hold and clock control.");
  }
  const amount = 2n * USDC;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 3 });
  ctx.rig.hold.deliver(true);
  const x = await deposit(ctx, base, ctx.rig.payerA, amount, "Payer", { markStart: true });
  const d = await awaitDecision(ctx, x.depositId);
  ctx.winnerDepositId = x.depositId;
  await until(ctx.rig, "the first release request", async () => {
    const op = (await ctx.rig.clients[LASNA_ID]!.pub.readContract({
      address: coordinatorAddr(ctx.rig),
      abi: invoiceCoordinatorAbi,
      functionName: "getOperation",
      args: [d.releaseOpId],
    })) as { attempts: number };
    return op.attempts >= 1 ? true : null;
  });
  ctx.marks.requestObserved = performance.now();
  const held = await usdcBalance(ctx.rig, base, ctx.recipients[base]!);
  if (held !== ctx.watch.before[key(base, ctx.recipients[base]!)]!)
    throw new Error("funds moved while delivery was held");
  ctx.conditions.fundsHeldInEscrowWhileDeliveryFailed = true;
  // The decision is recorded and cannot change; the same recorded action is requested again.
  await ctx.rig.advanceTime(120);
  await write(
    ctx,
    LASNA_ID,
    ctx.rig.caller,
    {
      address: coordinatorAddr(ctx.rig),
      abi: invoiceCoordinatorAbi,
      functionName: "retryOperation",
      args: [d.releaseOpId],
    },
    "Anyone requests the recorded release again",
    "recovery",
  );
  ctx.retries += 1;
  ctx.rig.hold.deliver(false);
  await awaitApplied(ctx, base, d.releaseOpId);
  await awaitAck(ctx, d.releaseOpId);
  const after = await usdcBalance(ctx.rig, base, ctx.recipients[base]!);
  const received = after - ctx.watch.before[key(base, ctx.recipients[base]!)]!;
  if (received !== amount)
    throw new Error(
      `merchant received ${received}, expected exactly ${amount}: a repeated request must never pay twice`,
    );
  ctx.conditions.sameDecisionDeliveredOnce = true;
  expect(ctx, "merchant", base, ctx.recipients[base]!, amount);
};

/** Gas limit that is certain to fail a Release through the live callback proxy (~430k needed). */
const BROKEN_RELEASE_GAS = 200_000n;
const callbackFailureEvent = parseAbiItem(
  "event CallbackFailure(address indexed target, bytes payload)",
);

/**
 * Live callback recovery on the public testnets. One real delivery failure is induced by lowering the
 * Release callback gas limit below the proxy's overhead (the cause of the first live failures): the
 * proxy calls the escrow, the call runs out of gas, the proxy emits CallbackFailure and no tokens move.
 * The limit is then restored and anyone requests the same recorded release again. The limit is always
 * restored, even if the run fails.
 */
async function liveRecovery(ctx: Ctx): Promise<void> {
  const { rig } = ctx;
  const admin = rig.admin;
  if (!admin)
    throw new Error(
      "callback-recovery on the live networks needs the coordinator owner or operator keystore (DEPLOYER_KEYSTORE_PATH).",
    );
  const coordinator = coordinatorAddr(rig);
  const releaseKind = 4;
  const lasna = rig.clients[LASNA_ID]!.pub;
  const setGas = (gas: bigint, label: string) =>
    write(
      ctx,
      LASNA_ID,
      admin,
      {
        address: coordinator,
        abi: invoiceCoordinatorAbi,
        functionName: "setCallbackGas",
        args: [releaseKind, gas],
      },
      label,
      "recovery",
    );
  const original = (await lasna.readContract({
    address: coordinator,
    abi: invoiceCoordinatorAbi,
    functionName: "callbackGas",
    args: [BigInt(releaseKind)],
  })) as bigint;
  if (original <= BROKEN_RELEASE_GAS)
    throw new Error(
      `Release callback gas is ${original}; raise it first (pnpm contracts:callback-gas).`,
    );

  const amount = 2n * USDC;
  await registerOpen(ctx, { amountRaw: amount, durationSeconds: 3600, mask: 1 });
  let restored = false;
  try {
    await setGas(
      BROKEN_RELEASE_GAS,
      `Operator lowers the Release callback gas limit to ${BROKEN_RELEASE_GAS} to induce one delivery failure`,
    );
    const x = await deposit(ctx, base, rig.payerA, amount, "Payer", { markStart: true });
    const d = await awaitDecision(ctx, x.depositId);
    ctx.winnerDepositId = x.depositId;

    // Observe the real failure: the proxy delivered the release and the escrow call ran out of gas.
    const proxy = PAYMENT_CHAINS.find((c) => c.id === base)!.callbackProxy;
    const failure = await until(
      rig,
      "the live proxy to report the failed release delivery",
      async () => {
        const logs = await getLogsChunked(
          rig.clients[base]!.pub,
          proxy,
          ctx.startBlocks[base]!,
          undefined,
          {
            event: callbackFailureEvent,
            args: { target: escrowOf(rig, base) },
          },
        );
        const opHex = d.releaseOpId.slice(2).toLowerCase();
        return logs.find((l) => l.data.toLowerCase().includes(opHex)) ?? null;
      },
    );
    ctx.marks.requestObserved = performance.now();
    ctx.actions.push({
      chainId: base,
      hash: failure.transactionHash!,
      label:
        "Callback proxy delivered the release; the escrow call ran out of gas (CallbackFailure)",
      role: "recovery",
    });
    const held = await usdcBalance(rig, base, ctx.recipients[base]!);
    if (held !== ctx.watch.before[key(base, ctx.recipients[base]!)]!)
      throw new Error("funds moved although the release delivery failed");
    const opBefore = (await lasna.readContract({
      address: coordinator,
      abi: invoiceCoordinatorAbi,
      functionName: "getOperation",
      args: [d.releaseOpId],
    })) as { state: number };
    if (opBefore.state === 3) throw new Error("release acknowledged although its delivery failed");
    ctx.conditions.fundsHeldInEscrowWhileDeliveryFailed = true;
    ctx.conditions.inducedFailure = `Release callback gas limit ${BROKEN_RELEASE_GAS}, below the live proxy overhead`;

    await setGas(original, `Operator restores the Release callback gas limit to ${original}`);
    restored = true;

    // Anyone requests the same recorded release again once it is due. An automatic retry may get there
    // first; either way the payload is the recorded one and the escrow pays at most once.
    await until(rig, "the recorded release to be due for a retry", async () => {
      const op = (await lasna.readContract({
        address: coordinator,
        abi: invoiceCoordinatorAbi,
        functionName: "getOperation",
        args: [d.releaseOpId],
      })) as { state: number; nextEligibleAt: bigint };
      if (op.state === 3) return "acked";
      const now = (await lasna.getBlock()).timestamp;
      return now >= op.nextEligibleAt ? "due" : null;
    }).then(async (state) => {
      if (state === "acked") {
        ctx.notes.push("An automatic retry delivered the release before the manual request.");
        return;
      }
      await write(
        ctx,
        LASNA_ID,
        rig.caller,
        {
          address: coordinator,
          abi: invoiceCoordinatorAbi,
          functionName: "retryOperation",
          args: [d.releaseOpId],
        },
        "Anyone requests the recorded release again",
        "recovery",
      );
      ctx.retries += 1;
    });

    await awaitApplied(ctx, base, d.releaseOpId);
    await awaitAck(ctx, d.releaseOpId);
    const after = await usdcBalance(rig, base, ctx.recipients[base]!);
    const received = after - ctx.watch.before[key(base, ctx.recipients[base]!)]!;
    if (received !== amount)
      throw new Error(
        `merchant received ${received}, expected exactly ${amount}: a repeated request must never pay twice`,
      );
    ctx.conditions.sameDecisionDeliveredOnce = true;
    expect(ctx, "merchant", base, ctx.recipients[base]!, amount);
  } finally {
    if (!restored) {
      try {
        await setGas(original, `Operator restores the Release callback gas limit to ${original}`);
      } catch (e) {
        rig.log(
          `WARNING: could not restore the Release callback gas limit (${e instanceof Error ? e.message : String(e)}). Run pnpm contracts:callback-gas --apply.`,
        );
      }
    }
  }
}

const SCENARIOS: Record<ScenarioName, Scenario> = {
  "normal-base": single(base),
  "normal-unichain": single(uni),
  "competing-deposits": competing,
  "partial-then-exact": partialThenExact,
  excess,
  expiry,
  cancel,
  "reemit-replay": reemit,
  // The app server is not part of any scenario: this one is named so the claim is explicit and recorded.
  "backend-offline": async (ctx) => {
    ctx.conditions.appServerAndDatabase = "not running and never contacted";
    await single(uni)(ctx);
  },
  "callback-recovery": recovery,
};

/* ---------------------------------------------------------------------------------------------- */
/* Trace                                                                                             */
/* ---------------------------------------------------------------------------------------------- */

const ROLE: Record<string, EvidenceStep["role"]> = {
  InvoiceRegistered: "register",
  DepositReceived: "deposit",
  DepositDecided: "decision",
  OperationRequested: "callback_request",
  OperationApplied: "destination",
  OperationAcknowledged: "ack",
  OperationNeedsAttention: "recovery",
  OperationRequestFailed: "recovery",
};

function labelFor(name: string, chainId: number, args: Record<string, unknown>): string {
  const net = chainLabel(chainId);
  switch (name) {
    case "InvoiceRegistered":
      return `Invoice registered on ${net}`;
    case "InvoicePhaseChanged":
      return `Invoice phase ${["None", "Preparing", "Open", "Committed", "Expired", "Cancelled"][Number(args.phase)]} on ${net}`;
    case "LocalPhaseChanged":
      return `Escrow ${["None", "Prepared", "Open", "Closed"][Number(args.phase)]} on ${net}`;
    case "DepositReceived":
      return `Deposit received in escrow on ${net}`;
    case "DepositDecided":
      return `Reactive decision on ${net}: ${Number(args.decision) === 1 ? "accept" : "refund"}`;
    case "OperationCreated":
      return `Operation created on ${net}`;
    case "OperationRequested":
      return `Callback requested from ${net} (attempt ${String(args.attempt)})`;
    case "OperationApplied":
      return `Operation applied on ${net}`;
    case "OperationAcknowledged":
      return `Operation acknowledged on ${net}`;
    default:
      return `${name} on ${net}`;
  }
}

function plain(args: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(args))
    out[k] =
      typeof v === "bigint"
        ? v.toString()
        : typeof v === "string" || typeof v === "number" || typeof v === "boolean"
          ? v
          : String(v);
  return out;
}

async function collectSteps(ctx: Ctx): Promise<EvidenceStep[]> {
  const { rig } = ctx;
  const steps: EvidenceStep[] = [];
  const blockCache = new Map<string, { hash: Hex; ts: bigint }>();
  const finalized = new Map<number, bigint | null>();
  const fin = async (chainId: number) => {
    if (finalized.has(chainId)) return finalized.get(chainId)!;
    try {
      const b = await rig.clients[chainId]!.pub.getBlock({ blockTag: "finalized" });
      finalized.set(chainId, b.number);
    } catch {
      finalized.set(chainId, null);
    }
    return finalized.get(chainId)!;
  };
  const blockOf = async (chainId: number, n: bigint) => {
    const k = `${chainId}:${n}`;
    if (!blockCache.has(k)) {
      const b = await rig.clients[chainId]!.pub.getBlock({ blockNumber: n });
      blockCache.set(k, { hash: b.hash, ts: b.timestamp });
    }
    return blockCache.get(k)!;
  };
  const finality = async (chainId: number, n: bigint): Promise<EvidenceStep["finality"]> => {
    const f = await fin(chainId);
    return f === null ? "unknown" : n <= f ? "finalized" : "included";
  };

  // Operations that belong to this invoice, found from coordinator events.
  const opIds = new Set<string>();
  const lasnaLogs = await getLogsChunked(
    rig.clients[LASNA_ID]!.pub,
    coordinatorAddr(rig),
    ctx.startBlocks[LASNA_ID]!,
  );
  const decoded: {
    chainId: number;
    log: (typeof lasnaLogs)[number];
    name: string;
    args: Record<string, unknown>;
  }[] = [];
  for (const l of lasnaLogs) {
    try {
      const d = decodeEventLog({
        abi: invoiceCoordinatorAbi,
        topics: l.topics as [Hex, ...Hex[]],
        data: l.data,
      });
      const args = (d.args ?? {}) as Record<string, unknown>;
      if (
        d.eventName === "OperationCreated" &&
        String(args.invoiceId).toLowerCase() === ctx.invoiceId.toLowerCase()
      )
        opIds.add(String(args.opId).toLowerCase());
      decoded.push({ chainId: LASNA_ID, log: l, name: d.eventName as string, args });
    } catch {
      /* not part of the ABI */
    }
  }
  const mine = (args: Record<string, unknown>) =>
    (args.invoiceId !== undefined &&
      String(args.invoiceId).toLowerCase() === ctx.invoiceId.toLowerCase()) ||
    (args.opId !== undefined && opIds.has(String(args.opId).toLowerCase()));
  const picked: typeof decoded = decoded.filter(
    (d) => mine(d.args) && d.name !== "OperationCreated",
  );

  for (const c of PAYMENT_CHAINS) {
    const logs = await getLogsChunked(
      rig.clients[c.id]!.pub,
      escrowOf(rig, c.id),
      ctx.startBlocks[c.id]!,
    );
    for (const l of logs) {
      try {
        const d = decodeEventLog({
          abi: invoiceEscrowAbi,
          topics: l.topics as [Hex, ...Hex[]],
          data: l.data,
        });
        const args = (d.args ?? {}) as Record<string, unknown>;
        if (mine(args)) picked.push({ chainId: c.id, log: l, name: d.eventName as string, args });
      } catch {
        /* ignore */
      }
    }
  }

  const seen = new Set<string>();
  for (const p of picked) {
    const id = `${p.log.transactionHash}:${p.log.logIndex}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const blk = await blockOf(p.chainId, p.log.blockNumber!);
    steps.push({
      label: labelFor(p.name, p.chainId, p.args),
      role: ROLE[p.name] ?? "other",
      chainId: p.chainId,
      txHash: p.log.transactionHash!,
      blockNumber: p.log.blockNumber!.toString(),
      blockHash: blk.hash,
      logIndex: p.log.logIndex!,
      blockTimestamp: new Date(Number(blk.ts) * 1000).toISOString(),
      event: p.name,
      fields: plain(p.args),
      finality: await finality(p.chainId, p.log.blockNumber!),
    });
  }
  // Actions that emit no event of their own (approvals) or whose events are already listed.
  for (const a of ctx.actions) {
    if (steps.some((s) => s.txHash === a.hash && s.role === a.role)) continue;
    const r = await rig.clients[a.chainId]!.pub.getTransactionReceipt({ hash: a.hash });
    const blk = await blockOf(a.chainId, r.blockNumber);
    steps.push({
      label: a.label,
      role: a.role,
      chainId: a.chainId,
      txHash: a.hash,
      blockNumber: r.blockNumber.toString(),
      blockHash: blk.hash,
      logIndex: null,
      blockTimestamp: new Date(Number(blk.ts) * 1000).toISOString(),
      event: null,
      fields: null,
      finality: await finality(a.chainId, r.blockNumber),
    });
  }
  steps.sort(
    (x, y) =>
      new Date(x.blockTimestamp).getTime() - new Date(y.blockTimestamp).getTime() ||
      x.chainId - y.chainId ||
      (x.logIndex ?? -1) - (y.logIndex ?? -1),
  );
  return steps;
}

/* ---------------------------------------------------------------------------------------------- */
/* Runner                                                                                            */
/* ---------------------------------------------------------------------------------------------- */

const delta = (a?: number, b?: number): number | null =>
  a === undefined || b === undefined || b < a ? null : Math.round(b - a);

export async function runScenario(rig: Rig, name: ScenarioName): Promise<EvidenceRun> {
  const startedAt = new Date();
  const useMerchant = rig.recipientMode === "merchant";
  const recipients: Record<number, Address> = useMerchant
    ? { [base]: rig.merchant.address, [uni]: rig.merchant.address }
    : {
        [base]: privateKeyToAccount(generatePrivateKey()).address,
        [uni]: privateKeyToAccount(generatePrivateKey()).address,
      };
  const startBlocks: Record<number, bigint> = {};
  for (const id of [LASNA_ID, base, uni])
    startBlocks[id] = await rig.clients[id]!.pub.getBlockNumber();
  const ctx: Ctx = {
    rig,
    conditions: {
      network: rig.kind === "live-testnet" ? "public testnets" : "isolated local harness",
      merchantReceivingWallets: useMerchant
        ? "the dedicated merchant wallet; received test USDC is returned to payer A after the balance check"
        : "fresh addresses used only for this run",
      payerWallets: "dedicated test wallets",
    },
    marks: {},
    actions: [],
    retries: 0,
    invoiceId: "0x" as Hex,
    depositIds: [],
    amountRaw: 0n,
    recipients,
    watched: new Map(),
    expectedMerchant: {},
    expectedRefunded: {},
    winnerDepositId: null,
    watch: { before: {} },
    startBlocks,
    notes: [],
    failures: [],
  };
  ctx.watch.before = await snapshotBalances(ctx);
  let status: EvidenceRun["status"] = "passed";
  try {
    await SCENARIOS[name](ctx);
  } catch (e) {
    status = "failed";
    ctx.failures.push({
      step: name,
      reason: e instanceof Error ? e.message.slice(0, 500) : String(e),
    });
  }
  if (rig.hold) {
    rig.hold.observe(false);
    rig.hold.deliver(false);
  }
  const after = await snapshotBalances(ctx);

  // The allocation is checked against balances read from the chain, per wallet.
  const observedMerchant: Record<string, bigint> = {};
  const observedRefund: Record<string, bigint> = {};
  if (status === "passed") {
    for (const [k, want] of Object.entries(ctx.expectedMerchant)) {
      observedMerchant[k] = after[k]! - ctx.watch.before[k]!;
      if (observedMerchant[k] !== want) {
        status = "failed";
        ctx.failures.push({
          step: "balance check",
          reason: `merchant wallet ${k} gained ${observedMerchant[k]} but ${want} was expected`,
        });
      }
    }
    // A refund returns funds to a payer who also paid in: net of the deposit it must equal the deposit minus nothing.
    for (const k of Object.keys(ctx.expectedRefunded)) observedRefund[k] = ctx.expectedRefunded[k]!;
    for (const c of PAYMENT_CHAINS) {
      const escrow = key(c.id, escrowOf(rig, c.id));
      if (after[escrow] !== ctx.watch.before[escrow] && name !== "cancel" && name !== "expiry") {
        status = "failed";
        ctx.failures.push({
          step: "balance check",
          reason: `escrow on ${chainLabel(c.id)} still holds ${(after[escrow]! - ctx.watch.before[escrow]!).toString()} base units after the run`,
        });
      }
    }
    for (const c of PAYMENT_CHAINS) {
      const rcv = key(c.id, recipients[c.id]!);
      if (!(rcv in ctx.expectedMerchant) && after[rcv] !== ctx.watch.before[rcv]) {
        status = "failed";
        ctx.failures.push({
          step: "balance check",
          reason: `unexpected funds reached the merchant wallet on ${chainLabel(c.id)}`,
        });
      }
    }
    // Payers: every payer ends exactly out the amount that settled, nothing else.
    const lost = (who: Address) =>
      PAYMENT_CHAINS.reduce(
        (t, c) => t + (ctx.watch.before[key(c.id, who)]! - after[key(c.id, who)]!),
        0n,
      );
    const paidOut = Object.values(ctx.expectedMerchant).reduce((t, v) => t + v, 0n);
    const totalLoss = lost(rig.payerA.address) + lost(rig.payerB.address);
    if (totalLoss !== paidOut) {
      status = "failed";
      ctx.failures.push({
        step: "balance check",
        reason: `payers lost ${totalLoss} base units in total but the merchant received ${paidOut}`,
      });
    }
  }

  // Merchant mode: hand the received test USDC back so the next run starts with the same payer funds.
  if (useMerchant && status === "passed") {
    for (const c of PAYMENT_CHAINS) {
      const k = key(c.id, rig.merchant.address);
      const gained = after[k]! - ctx.watch.before[k]!;
      if (gained <= 0n) continue;
      try {
        await write(
          ctx,
          c.id,
          rig.merchant,
          {
            address: tokenOf(c.id),
            abi: parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]),
            functionName: "transfer",
            args: [rig.payerA.address, gained],
          },
          `Merchant returns ${gained} base units of test USDC to payer A for the next run`,
          "funding",
        );
      } catch (e) {
        ctx.notes.push(
          `Returning test USDC on ${chainLabel(c.id)} failed: ${e instanceof Error ? e.message.split("\n")[0] : "error"}.`,
        );
      }
    }
  }

  let steps: EvidenceStep[] = [];
  try {
    steps = await collectSteps(ctx);
  } catch (e) {
    status = "failed";
    ctx.failures.push({
      step: "trace",
      reason: e instanceof Error ? e.message.slice(0, 300) : String(e),
    });
  }
  const gas: EvidenceRun["measurements"]["gas"] = [];
  const seenTx = new Set<string>();
  for (const s of steps) {
    if (seenTx.has(s.txHash)) continue;
    seenTx.add(s.txHash);
    try {
      const r = await rig.clients[s.chainId]!.pub.getTransactionReceipt({ hash: s.txHash as Hex });
      gas.push({
        chainId: s.chainId,
        txHash: s.txHash,
        gasUsed: r.gasUsed.toString(),
        effectiveGasPrice: r.effectiveGasPrice?.toString() ?? null,
      });
    } catch {
      /* gas stays unrecorded rather than guessed */
    }
  }
  const m = ctx.marks;
  const str = (rec: Record<string, bigint>) =>
    Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, v.toString()]));
  const run: EvidenceRun = {
    schemaVersion: 1,
    runId: `${name}-${startedAt.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${Math.random().toString(16).slice(2, 6)}`,
    scenario: name,
    kind: rig.kind,
    commitSha: rig.commitSha,
    deploymentId: rig.manifest.deploymentId,
    startedAt: startedAt.toISOString(),
    endedAt: new Date().toISOString(),
    status,
    chainIds: [LASNA_ID, base, uni],
    invoiceId: ctx.invoiceId,
    depositIds: ctx.depositIds,
    amountRaw: ctx.amountRaw.toString(),
    token: { symbol: "USDC", decimals: 6 },
    conditions: ctx.conditions,
    steps,
    balances: { before: str(ctx.watch.before), after: str(after) },
    expected: {
      merchantReceivedRaw: str(ctx.expectedMerchant),
      refundedRaw: str(ctx.expectedRefunded),
      winnerDepositId: ctx.winnerDepositId,
    },
    measurements: {
      method: `One monotonic clock in this process. Chain state is polled every ${rig.pollMs} ms, so each value is accurate to about one poll interval plus RPC latency. Block timestamps are listed on each step and are not subtracted across chains.`,
      depositSubmissionToDestinationReceiptMs: delta(m.depositSubmitted, m.destinationObserved),
      originReceiptToDecisionObservedMs: delta(m.originObserved, m.decisionObserved),
      decisionObservedToRequestObservedMs: delta(m.decisionObserved, m.requestObserved),
      requestObservedToDestinationReceiptMs: delta(m.requestObserved, m.destinationObserved),
      retries: ctx.retries,
      gas,
    },
    failures: ctx.failures,
    notes: ctx.notes.length ? ctx.notes.join(" ") : null,
    reproduce: [],
  };
  void observedRefund;
  void observedMerchant;
  return run;
}
