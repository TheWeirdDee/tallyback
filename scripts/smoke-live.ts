/**
 * pnpm smoke:live [--scenario <name|all>] [--campaign <rounds>] [--out evidence/runs] [--race-first base|unichain]
 *
 * Runs real scenarios against the deployed contracts on Reactive Lasna, Base Sepolia and Unichain Sepolia
 * with dedicated test wallets, and writes one machine-generated evidence record per run. It spends test
 * funds and takes minutes per run, so it is never run by setup, tests or CI.
 *
 * Variables (see .env.example): BASE_RPC_URL, UNICHAIN_RPC_URL, LASNA_RPC_URL, DEPLOYMENT_MANIFEST,
 * MERCHANT_KEYSTORE_PATH, PAYER_A_KEYSTORE_PATH, PAYER_B_KEYSTORE_PATH, KEYSTORE_PASSWORD_FILE, and for
 * callback-recovery also DEPLOYER_KEYSTORE_PATH (the coordinator owner induces and clears one failure).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatEther } from "viem";
import { LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { flag, opt, loadDotEnv, requireEnv } from "./lib/env";
import { readKeystore } from "./lib/keystore";
import { liveChains } from "./lib/live";
import { liveRig } from "./lib/rigs";
import { ALL_SCENARIOS, runScenario, type ScenarioName } from "./lib/scenarios";

loadDotEnv();
const env = requireEnv([
  "BASE_RPC_URL",
  "UNICHAIN_RPC_URL",
  "LASNA_RPC_URL",
  "MERCHANT_KEYSTORE_PATH",
  "PAYER_A_KEYSTORE_PATH",
  "PAYER_B_KEYSTORE_PATH",
  "KEYSTORE_PASSWORD_FILE",
]);
const manifest = loadManifest(
  resolve(process.env.DEPLOYMENT_MANIFEST ?? "deployments/testnet.json"),
);
if (manifest.kind !== "testnet") {
  console.error(
    "This manifest is an isolated test deployment. Live evidence needs a testnet deployment.",
  );
  process.exit(1);
}
const password = readFileSync(env.KEYSTORE_PASSWORD_FILE!, "utf8").trim();
const merchant = readKeystore(resolve(env.MERCHANT_KEYSTORE_PATH!), password);
const payerA = readKeystore(resolve(env.PAYER_A_KEYSTORE_PATH!), password);
const payerB = readKeystore(resolve(env.PAYER_B_KEYSTORE_PATH!), password);
const chains = liveChains({
  BASE_RPC_URL: env.BASE_RPC_URL!,
  UNICHAIN_RPC_URL: env.UNICHAIN_RPC_URL!,
  LASNA_RPC_URL: env.LASNA_RPC_URL!,
});

const pick = opt("scenario", "all")!;
const wanted: ScenarioName[] =
  pick === "all"
    ? ALL_SCENARIOS.filter((s) => s !== "callback-recovery")
    : (pick.split(",") as ScenarioName[]);
for (const s of wanted) if (!ALL_SCENARIOS.includes(s)) throw new Error(`unknown scenario ${s}`);
const rounds = Number(opt("campaign", "1"));

// Preflight: fail before spending anything if a wallet cannot pay fees or hold test USDC.
const problems: string[] = [];
const native = async (c: (typeof chains)["base"], who: { address: `0x${string}` }) =>
  c.pub.getBalance({ address: who.address });
// The Lasna RPC requires gas x maxFeePerGas (about 0.13 lREACT for registerInvoice) to be available for
// each send, although a registration spends about 0.06. Require that for the first run plus the spend
// of the others, so a batch cannot run dry halfway.
const runCount = BigInt(wanted.length * rounds);
const merchantNeeds = 13n * 10n ** 16n + (runCount - 1n) * 7n * 10n ** 16n;
const merchantHas = await native(chains.lasna, merchant);
if (merchantHas < merchantNeeds)
  problems.push(
    `merchant needs ${formatEther(merchantNeeds)} lREACT on Reactive Lasna for ${runCount} run(s) (has ${formatEther(merchantHas)})`,
  );
for (const [label, c] of [
  ["Base Sepolia", chains.base],
  ["Unichain Sepolia", chains.unichain],
] as const) {
  if ((await native(c, merchant)) < 10n ** 14n)
    problems.push(`merchant needs a little ETH on ${label} to return test USDC after each run`);
}
for (const [name, w] of [
  ["payerA", payerA],
  ["payerB", payerB],
] as const) {
  for (const [label, c] of [
    ["Base Sepolia", chains.base],
    ["Unichain Sepolia", chains.unichain],
  ] as const) {
    if ((await native(c, w)) < 10n ** 14n) problems.push(`${name} needs ETH on ${label}`);
    const def = PAYMENT_CHAINS.find((p) => p.id === c.chainId)!;
    const bal = (await c.pub.readContract({
      address: def.usdc,
      abi: [
        {
          type: "function",
          name: "balanceOf",
          stateMutability: "view",
          inputs: [{ type: "address" }],
          outputs: [{ type: "uint256" }],
        },
      ] as const,
      functionName: "balanceOf",
      args: [w.address],
    })) as bigint;
    if (bal < 12_000_000n)
      problems.push(`${name} needs at least 12 test USDC on ${label} (has ${Number(bal) / 1e6})`);
  }
}
if (problems.length) {
  console.error("Preflight failed. Nothing was sent.\n - " + problems.join("\n - "));
  process.exit(1);
}

const out = resolve(opt("out", "evidence/runs")!);
mkdirSync(out, { recursive: true });

// callback-recovery induces one real delivery failure through the coordinator owner (see scenarios.ts).
const admin = wanted.includes("callback-recovery")
  ? readKeystore(resolve(requireEnv(["DEPLOYER_KEYSTORE_PATH"]).DEPLOYER_KEYSTORE_PATH!), password)
  : undefined;
const rig = liveRig({
  manifest,
  chains,
  merchant,
  payerA,
  payerB,
  caller: merchant,
  admin,
  log: (m) => console.log(`  ${m}`),
});
// Long campaigns pay the merchant wallet and return the USDC afterwards; --fresh-recipients uses a new address per run.
rig.recipientMode = flag("fresh-recipients") ? "fresh" : "merchant";
// --race-first unichain broadcasts the Unichain deposit first in races; the order is recorded in conditions.
rig.raceFirst = opt("race-first", "base") === "unichain" ? "unichain" : "base";
let failed = 0;
for (let r = 1; r <= rounds; r++) {
  for (const name of wanted) {
    console.log(`\n[${r}/${rounds}] ${name}`);
    const run = await runScenario(rig, name);
    run.reproduce = [
      `pnpm evidence:verify evidence/runs/${run.runId}.json`,
      ...run.steps
        .slice(0, 2)
        .map(
          (s) =>
            `cast receipt ${s.txHash} --rpc-url <${s.chainId === LASNA_ID ? "LASNA" : s.chainId === PAYMENT_CHAINS[0].id ? "BASE" : "UNICHAIN"}_RPC_URL>`,
        ),
    ];
    writeFileSync(resolve(out, `${run.runId}.json`), JSON.stringify(run, null, 2) + "\n");
    console.log(`  ${run.status.toUpperCase()}  ${run.runId}  (${run.steps.length} steps)`);
    for (const f of run.failures) console.log(`    failure: ${f.reason}`);
    if (run.status !== "passed") failed++;
  }
}
console.log(`\nDone. ${failed} failed run(s). Verify independently with: pnpm evidence:verify`);
process.exit(failed ? 1 : 0);
