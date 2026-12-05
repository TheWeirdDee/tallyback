/**
 * pnpm campaign:live [--run] [--max <n>] [--only <scenario,...>] [--out evidence/runs]
 *
 * The live measurement campaign: 40 real scenario runs in the cohorts the specification sets out. Without
 * --run it only reads the evidence already recorded, prints what is done and what is missing, checks the
 * funding the remaining runs need, and writes evidence/CAMPAIGN.md. With --run it runs the missing
 * scenarios one at a time through `pnpm smoke:live` (whose preflight refuses to start a run the wallets
 * cannot pay for), rewriting the report after every run. It stops at the first preflight refusal so a
 * campaign never half-runs on empty wallets; rerun it after funding and it continues where it left off.
 *
 * Every record counts in the denominator: failed and incomplete runs are listed, never dropped. The report is
 * generated from the evidence files only; verify them independently with `pnpm evidence:verify`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { erc20Abi, formatEther, type Address } from "viem";
import { LASNA, LASNA_ID, PAYMENT_CHAINS, type EvidenceRun } from "@tallyback/shared";
import { payableAbi } from "@tallyback/shared/abi";
import { loadManifest } from "@tallyback/shared/node";
import { flag, loadDotEnv, opt } from "./lib/env";
import { readKeystore } from "./lib/keystore";
import { liveChain } from "./lib/live";

loadDotEnv();
type Scenario = EvidenceRun["scenario"];

/** The specification's cohorts. Each cohort's target is split over its scenarios as evenly as possible. */
const COHORTS: { name: string; target: number; scenarios: Scenario[]; note?: string }[] = [
  { name: "Normal Base", target: 5, scenarios: ["normal-base"] },
  { name: "Normal Unichain", target: 5, scenarios: ["normal-unichain"] },
  {
    name: "Competing cross-chain deposits",
    target: 10,
    scenarios: ["competing-deposits"],
    note: "at least one win for each network; broadcast order recorded per run",
  },
  {
    name: "Late additional, partial and excess deposits",
    target: 5,
    scenarios: ["partial-then-exact", "excess"],
  },
  { name: "Expiry and cancel", target: 5, scenarios: ["expiry", "cancel"] },
  { name: "Callback failure and recovery", target: 5, scenarios: ["callback-recovery"] },
  { name: "Duplicate and replay safety", target: 5, scenarios: ["reemit-replay"] },
];
const EXTRA: Scenario[] = ["backend-offline"];

const dir = resolve(opt("out", "evidence/runs")!);
function load(): EvidenceRun[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as EvidenceRun)
    .filter((r) => r.kind === "live-testnet")
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** Observer measurements recorded by the run (one monotonic clock), in seconds. */
function timings(r: EvidenceRun) {
  const m = r.measurements;
  const sec = (ms: number | null) => (ms === null ? null : Math.round(ms / 100) / 10);
  return {
    toDecision: sec(m.originReceiptToDecisionObservedMs),
    toApplied: sec(m.depositSubmissionToDestinationReceiptMs),
  };
}
/** lREACT spent on Lasna by the run's recorded transactions (registration and reactive callbacks). */
function lasnaSpendWei(r: EvidenceRun): bigint {
  return r.measurements.gas
    .filter((g) => g.chainId === LASNA_ID)
    .reduce((n, g) => n + BigInt(g.gasUsed) * BigInt(g.effectiveGasPrice ?? "0"), 0n);
}
function stats(xs: number[]) {
  if (!xs.length) return "n/a";
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]!;
  return `median ${q(0.5)} s, p90 ${q(0.9)} s, min ${s[0]} s, max ${s[s.length - 1]} s (n=${s.length})`;
}

/** Remaining runs per scenario, filling each cohort's scenarios evenly. */
function plan(runs: EvidenceRun[]) {
  const passed = (s: Scenario) =>
    runs.filter((r) => r.scenario === s && r.status === "passed").length;
  const todo: Scenario[] = [];
  for (const c of COHORTS) {
    const have = c.scenarios.map(passed);
    let missing = c.target - have.reduce((a, b) => a + b, 0);
    while (missing > 0) {
      const i = have.indexOf(Math.min(...have));
      have[i]!++;
      todo.push(c.scenarios[i]!);
      missing--;
    }
  }
  // Races first: both winner directions are the scarcest proof, and they must come from natural order.
  return [
    ...todo.filter((s) => s === "competing-deposits"),
    ...todo.filter((s) => s !== "competing-deposits"),
  ];
}

function report(runs: EvidenceRun[], funding: string[]): string {
  const todo = plan(runs);
  const lines: string[] = [];
  const passedTotal = COHORTS.reduce(
    (n, c) =>
      n +
      Math.min(
        c.target,
        runs.filter((r) => c.scenarios.includes(r.scenario) && r.status === "passed").length,
      ),
    0,
  );
  lines.push("# Live measurement campaign");
  lines.push("");
  lines.push(
    `Generated by \`pnpm campaign:live\` from the records in \`evidence/runs\` on ${new Date().toISOString()}. ` +
      `Target: 40 runs. Counted toward the target: **${passedTotal} / 40**. Still to run: **${todo.length}**. ` +
      `Gate: **${todo.length ? "incomplete" : "complete"}**.`,
  );
  lines.push("");
  lines.push(
    "Every record is listed, including failed runs. Verify any of them with `pnpm evidence:verify <file>`.",
  );
  lines.push("");
  lines.push(
    "| Cohort | Target | Passed | Failed | Still to run | Deposit receipt to decision | Deposit sent to settlement receipt |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | --- | --- |");
  for (const c of COHORTS) {
    const mine = runs.filter((r) => c.scenarios.includes(r.scenario));
    const ok = mine.filter((r) => r.status === "passed");
    const t = ok.map(timings);
    lines.push(
      `| ${c.name}${c.note ? ` (${c.note})` : ""} | ${c.target} | ${ok.length} | ${mine.length - ok.length} | ${todo.filter((s) => c.scenarios.includes(s)).length} | ${stats(t.flatMap((x) => (x.toDecision === null ? [] : [x.toDecision])))} | ${stats(t.flatMap((x) => (x.toApplied === null ? [] : [x.toApplied])))} |`,
    );
  }
  const extra = runs.filter((r) => EXTRA.includes(r.scenario));
  if (extra.length)
    lines.push(
      `| Backend offline (extra, not in the 40) | – | ${extra.filter((r) => r.status === "passed").length} | ${extra.filter((r) => r.status !== "passed").length} | – | – | – |`,
    );
  lines.push("");
  const races = runs.filter((r) => r.scenario === "competing-deposits" && r.status === "passed");
  const winners = new Map<string, number>();
  for (const r of races) {
    const w = String((r.conditions as Record<string, unknown>).winnerNetwork ?? "unknown");
    winners.set(w, (winners.get(w) ?? 0) + 1);
  }
  lines.push(
    `Race winners (each record states which deposit was broadcast first): ${[...winners].map(([k, v]) => `${k} ${v}`).join(", ") || "none yet"}.` +
      (winners.size < 2 && races.length
        ? " Both directions have not been observed yet; the gate needs at least one win on each network."
        : ""),
  );
  lines.push("");
  if (todo.length) {
    const count = new Map<string, number>();
    for (const s of todo) count.set(s, (count.get(s) ?? 0) + 1);
    lines.push(`Still to run: ${[...count].map(([k, v]) => `${k} x${v}`).join(", ")}.`);
    lines.push("");
  }
  if (funding.length) {
    lines.push("Funding check at generation time:");
    lines.push("");
    for (const f of funding) lines.push(`- ${f}`);
    lines.push("");
  }
  lines.push("## All records");
  lines.push("");
  lines.push("| Run | Status | Commit | Started | Deposit sent to settlement receipt | Notes |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const r of runs) {
    const t = timings(r);
    lines.push(
      `| \`${r.runId}\` | ${r.status} | \`${r.commitSha.slice(0, 7)}\` | ${r.startedAt} | ${t.toApplied ?? "–"} s | ${
        r.failures
          .map((f) => f.reason)
          .join("; ")
          .replace(/\|/g, "/") || ""
      } |`,
    );
  }
  lines.push("");
  lines.push(
    "Timings are the observer measurements each run records with one monotonic clock while polling chain state every two seconds (see `measurements.method` in each record); block timestamps are not subtracted across chains.",
  );
  return lines.join("\n") + "\n";
}

async function funding(
  remaining: number,
  runs: EvidenceRun[],
): Promise<{ lines: string[]; ok: boolean }> {
  const lines: string[] = [];
  let ok = true;
  try {
    const manifest = loadManifest(
      resolve(process.env.DEPLOYMENT_MANIFEST || "deployments/testnet.json"),
    );
    const lasna = liveChain(LASNA_ID, process.env.LASNA_RPC_URL || LASNA.publicRpc);
    const coordinator = manifest.lasna.coordinator.address as Address;
    const reserves = (await lasna.pub.readContract({
      address: manifest.lasna.systemContract as Address,
      abi: payableAbi,
      functionName: "reserves",
      args: [coordinator],
    })) as bigint;
    // Measured from the recorded runs: Lasna gas of registration plus reactive callbacks, per passed run.
    const spent = runs.filter((r) => r.status === "passed").map(lasnaSpendWei);
    const perRun = spent.length
      ? spent.reduce((a, b) => a + b, 0n) / BigInt(spent.length)
      : 25n * 10n ** 16n;
    const coordNeed = BigInt(remaining) * perRun;
    lines.push(
      `Coordinator reserve ${formatEther(reserves)} lREACT; the remaining ${remaining} run(s) need about ${formatEther(coordNeed)} (recorded runs average ${formatEther(perRun)} of Lasna gas each).`,
    );
    if (reserves < coordNeed) ok = false;
    const merchantPath = process.env.MERCHANT_KEYSTORE_PATH;
    if (merchantPath && existsSync(merchantPath)) {
      const addr =
        `0x${(JSON.parse(readFileSync(merchantPath, "utf8")) as { address: string }).address.replace(/^0x/, "")}` as Address;
      const bal = await lasna.pub.getBalance({ address: addr });
      const need = remaining ? 13n * 10n ** 16n + BigInt(remaining - 1) * 7n * 10n ** 16n : 0n;
      lines.push(
        `Merchant ${addr} holds ${formatEther(bal)} lREACT; the remaining runs need about ${formatEther(need)}.`,
      );
      if (bal < need) ok = false;
    }
    if (!ok)
      lines.push(
        "Top up with `pnpm fund:lreact <wallet> <eth>` (Base Sepolia ETH, 1 ETH gives 100 lREACT); fund the coordinator with depositTo on the system contract, or from the app's Health page.",
      );
  } catch (e) {
    lines.push(
      `Funding could not be read: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`,
    );
  }
  return { lines, ok };
}

const out = resolve("evidence/CAMPAIGN.md");
const write = async () => {
  const runs = load();
  const f = await funding(plan(runs).length, runs);
  writeFileSync(out, report(runs, f.lines));
  // Keep generated files in the repository's style so `pnpm lint` stays clean.
  spawnSync(
    process.execPath,
    [resolve("node_modules/prettier/bin/prettier.cjs"), "--write", "--log-level", "warn", out, dir],
    {
      stdio: "ignore",
    },
  );
  return { runs, ok: f.ok };
};

let { runs } = await write();
console.log(readFileSync(out, "utf8").split("## All records")[0]);
if (!flag("run")) {
  console.log(`Plan only. Written to ${out}. Add --run to execute the missing runs.`);
  process.exit(0);
}

/**
 * Races send the winner's USDC to the merchant, who returns it to payer A, so payer B drifts down on whichever
 * network it pays from. Before each run, if a payer is close to the 12 USDC the preflight requires on a chain,
 * move half the difference from the other payer. These are transfers between the campaign's own test wallets.
 */
async function rebalancePayers(): Promise<void> {
  const pa = process.env.PAYER_A_KEYSTORE_PATH;
  const pb = process.env.PAYER_B_KEYSTORE_PATH;
  if (!pa || !pb) return;
  const pw = readFileSync(
    process.env.KEYSTORE_PASSWORD_FILE || ".secrets/keystore.pass",
    "utf8",
  ).trim();
  const [A, B] = [readKeystore(resolve(pa), pw), readKeystore(resolve(pb), pw)];
  for (const def of PAYMENT_CHAINS) {
    const rpc =
      (def.id === PAYMENT_CHAINS[0].id ? process.env.BASE_RPC_URL : process.env.UNICHAIN_RPC_URL) ||
      def.publicRpc;
    const c = liveChain(def.id, rpc);
    const bal = (w: Address) =>
      c.pub.readContract({
        address: def.usdc,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [w],
      });
    const [a, b] = [await bal(A.address), await bal(B.address)];
    if ((a < b ? a : b) >= 14_000_000n) continue;
    const move = ((a > b ? a - b : b - a) / 2n / 1_000_000n) * 1_000_000n;
    if (move < 1_000_000n) continue;
    const [from, to] = a > b ? [A, B] : [B, A];
    const w = c.wallet(from);
    const hash = await w.writeContract({
      account: from,
      chain: w.chain,
      address: def.usdc,
      abi: erc20Abi,
      functionName: "transfer",
      args: [to.address, move],
    });
    await c.pub.waitForTransactionReceipt({ hash });
    console.log(
      `Rebalanced ${Number(move) / 1e6} test USDC between the payers on ${def.name} (${hash}).`,
    );
  }
}

const max = Number(opt("max", "1000"));
// --only a,b limits this session to those scenarios (for example the ones a funding shortfall still allows).
const only = opt("only")?.split(",");
let done = 0;
let failed = 0;
for (;;) {
  const next = plan(runs).find((x) => !only || only.includes(x));
  if (!next || done >= max) break;
  console.log(`\n=== campaign run ${done + 1}: ${next} ===`);
  await rebalancePayers().catch((e) =>
    console.log(`Payer rebalance skipped: ${e instanceof Error ? e.message : String(e)}`),
  );
  // Alternate the broadcast order in races toward the direction with fewer wins (disclosed per record).
  const wins = (net: string) =>
    runs.filter(
      (x) =>
        x.scenario === "competing-deposits" &&
        x.status === "passed" &&
        (x.conditions as Record<string, unknown>).winnerNetwork === net,
    ).length;
  const raceFirst = wins("Unichain Sepolia") < wins("Base Sepolia") ? "unichain" : "base";
  const r = spawnSync(
    process.execPath,
    [
      resolve("node_modules/tsx/dist/cli.mjs"),
      "scripts/smoke-live.ts",
      "--scenario",
      next,
      "--out",
      dir,
      "--race-first",
      raceFirst,
    ],
    { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
  );
  process.stdout.write(r.stdout ?? "");
  process.stderr.write(r.stderr ?? "");
  if (/Preflight failed/.test(`${r.stdout}${r.stderr}`)) {
    console.log(
      "\nStopped: the wallets cannot pay for another run. Fund them and rerun to continue.",
    );
    break;
  }
  done++;
  if (r.status !== 0) failed++;
  // A run that failed is recorded and counts in the denominator; the plan retries the scenario.
  if (failed >= 3) {
    console.log("\nStopped after three failed runs. Read the records before spending more.");
    break;
  }
  ({ runs } = await write());
}
({ runs } = await write());
console.log(`\n${done} run(s) this session, ${failed} failed. Report: ${out}`);
