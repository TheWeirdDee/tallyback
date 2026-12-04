import { type Hex, decodeEventLog } from "viem";
import type { PublicClient } from "viem";
import { evidenceRunSchema, type EvidenceRun } from "@tallyback/shared";
import { invoiceCoordinatorAbi, invoiceEscrowAbi } from "@tallyback/shared/abi";

type Decoded = { eventName: string; args: Record<string, unknown> };

function decodeAny(log: { topics: readonly Hex[]; data: Hex }): Decoded | null {
  for (const abi of [invoiceCoordinatorAbi, invoiceEscrowAbi]) {
    try {
      return decodeEventLog({
        abi,
        topics: log.topics as [Hex, ...Hex[]],
        data: log.data,
      }) as unknown as Decoded;
    } catch {
      /* try the other ABI */
    }
  }
  return null;
}

export interface VerifyOutcome {
  runId: string;
  ok: boolean;
  checked: number;
  problems: string[];
}

/**
 * Re-checks a stored run against the chains, independently of the process that produced it: every
 * transaction must exist in the claimed block, every claimed event must be in that transaction's logs with
 * the same decoded fields, and the allocation must be recomputed from the escrow's own applied-operation
 * events and compared with the record. A record that cannot be checked is reported, never assumed good.
 */
export async function verifyRun(
  input: unknown,
  clients: Record<number, PublicClient>,
  opts: { allowIsolated?: boolean } = {},
): Promise<VerifyOutcome> {
  const parsed = evidenceRunSchema.safeParse(input);
  if (!parsed.success) {
    return {
      runId: String((input as { runId?: string })?.runId ?? "unknown"),
      ok: false,
      checked: 0,
      problems: [
        `schema: ${parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")} ${i.message}`)
          .join("; ")}`,
      ],
    };
  }
  const run: EvidenceRun = parsed.data;
  const problems: string[] = [];
  let checked = 0;
  if (run.kind === "isolated-test" && !opts.allowIsolated)
    problems.push(
      "kind is isolated-test: local harness records are not evidence about the public networks",
    );
  if (run.status !== "passed") problems.push(`run status is ${run.status}`);
  if (run.failures.length) problems.push(`${run.failures.length} recorded failure(s)`);

  // Keyed by chain and opId. `reemitOperationResult` repeats the OperationApplied event of an operation
  // that was already applied, without moving tokens again, so each operation counts once. A repeat with
  // different content is a conflict.
  const applied = new Map<
    string,
    {
      chainId: number;
      kind: number;
      result: number;
      amount: bigint;
      recipient: string;
    }
  >();
  for (const [i, s] of run.steps.entries()) {
    const where = `step ${i + 1} (${s.label})`;
    const client = clients[s.chainId];
    if (!client) {
      problems.push(`${where}: no RPC for chain ${s.chainId}`);
      continue;
    }
    try {
      const r = await client.getTransactionReceipt({ hash: s.txHash as Hex });
      checked++;
      if (r.status !== "success") problems.push(`${where}: transaction did not succeed`);
      if (r.blockNumber.toString() !== s.blockNumber)
        problems.push(`${where}: block number is ${r.blockNumber}, record says ${s.blockNumber}`);
      if (r.blockHash.toLowerCase() !== s.blockHash.toLowerCase())
        problems.push(`${where}: block hash differs (reorganised or altered)`);
      const b = await client.getBlock({ blockNumber: r.blockNumber });
      if (new Date(Number(b.timestamp) * 1000).toISOString() !== s.blockTimestamp)
        problems.push(`${where}: block timestamp differs`);
      if (s.event && s.logIndex !== null) {
        const log = r.logs.find((l) => l.logIndex === s.logIndex);
        if (!log) problems.push(`${where}: no log at index ${s.logIndex}`);
        else {
          const d = decodeAny(log);
          if (!d || d.eventName !== s.event)
            problems.push(
              `${where}: log decodes to ${d?.eventName ?? "nothing"}, record says ${s.event}`,
            );
          else if (s.fields) {
            for (const [k, v] of Object.entries(s.fields)) {
              const got =
                typeof d.args[k] === "bigint"
                  ? String(d.args[k])
                  : typeof d.args[k] === "string"
                    ? String(d.args[k]).toLowerCase()
                    : d.args[k];
              const want = typeof v === "string" ? v.toLowerCase() : v;
              if (got !== want)
                problems.push(
                  `${where}: field ${k} is ${String(got)}, record says ${String(want)}`,
                );
            }
            if (s.event === "OperationApplied") {
              const op = {
                chainId: s.chainId,
                kind: Number(d.args.kind),
                result: Number(d.args.result),
                amount: BigInt(d.args.amount as bigint),
                recipient: String(d.args.recipient).toLowerCase(),
              };
              const key = `${s.chainId}:${String(d.args.opId).toLowerCase()}`;
              const prev = applied.get(key);
              if (!prev) applied.set(key, op);
              else if (
                prev.kind !== op.kind ||
                prev.result !== op.result ||
                prev.amount !== op.amount ||
                prev.recipient !== op.recipient
              )
                problems.push(`${where}: operation ${key} reported again with different content`);
            }
          }
        }
      }
    } catch (e) {
      problems.push(
        `${where}: ${e instanceof Error ? e.message.split("\n")[0] : "could not be read"}`,
      );
    }
  }

  // Allocation recomputed from the escrows' own events: release is kind 4, refund is kind 5, result 1 = applied.
  const got = (kind: number) => {
    const m: Record<string, bigint> = {};
    for (const a of applied.values())
      if (a.kind === kind && a.result === 1)
        m[`${a.chainId}:${a.recipient}`] = (m[`${a.chainId}:${a.recipient}`] ?? 0n) + a.amount;
    return m;
  };
  const compare = (
    label: string,
    expected: Record<string, string>,
    actual: Record<string, bigint>,
  ) => {
    const e = Object.fromEntries(
      Object.entries(expected).map(([k, v]) => [k.toLowerCase(), BigInt(v)]),
    );
    for (const k of new Set([...Object.keys(e), ...Object.keys(actual)])) {
      if ((e[k] ?? 0n) !== (actual[k] ?? 0n))
        problems.push(
          `${label} ${k}: record expects ${e[k] ?? 0n}, applied operations on chain total ${actual[k] ?? 0n}`,
        );
    }
  };
  compare("released to", run.expected.merchantReceivedRaw, got(4));
  compare("refunded to", run.expected.refundedRaw, got(5));
  // Recorded balances must agree with the expected merchant allocation.
  for (const [k, v] of Object.entries(run.expected.merchantReceivedRaw)) {
    const before = BigInt(run.balances.before[k] ?? "0");
    const after = BigInt(run.balances.after[k] ?? "0");
    if (after - before !== BigInt(v))
      problems.push(`balance of ${k} moved by ${after - before}, expected ${v}`);
  }
  if (run.steps.length === 0) problems.push("record has no steps");
  return { runId: run.runId, ok: problems.length === 0, checked, problems };
}
