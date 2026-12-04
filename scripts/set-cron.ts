/**
 * pnpm contracts:cron [on|off]
 *
 * Shows or switches the coordinator's cron wakeup (`setCronEnabled`, owner or operator; this uses the
 * deployer keystore, which is the owner). Without an argument it only prints the state.
 *
 * Why it matters: Lasna produces a block about every second, so the Cron100 wakeup fires about every 100
 * seconds and every tick is a billed reactive transaction. Measured on 2026-12-03, an idle coordinator
 * spent about 0.6 lREACT per hour on ticks and ran into debt within hours, after which it reacts to
 * nothing. With cron off, registrations, deposits, decisions, releases, refunds and acknowledgements are
 * still dispatched immediately; only automatic retries and the lazy close after a terminal phase wait
 * for a wakeup, and anyone can trigger those with `processDue`, `expireInvoice` or `retryOperation`.
 * Turning cron on covers outstanding debt first, so fund the coordinator before switching it on.
 *
 * Variables: LASNA_RPC_URL, and for on/off DEPLOYER_KEYSTORE_PATH and KEYSTORE_PASSWORD_FILE. Optional
 * DEPLOYMENT_MANIFEST (default deployments/testnet.json).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatEther, type Address } from "viem";
import { LASNA, LASNA_ID } from "@tallyback/shared";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";
import { loadManifest } from "@tallyback/shared/node";
import { readKeystore } from "./lib/keystore";
import { loadDotEnv, requireEnv } from "./lib/env";
import { liveChain } from "./lib/live";

loadDotEnv();
const arg = process.argv.slice(2).find((a) => !a.startsWith("--"));
if (arg !== undefined && arg !== "on" && arg !== "off") {
  console.error("Usage: pnpm contracts:cron [on|off]");
  process.exit(2);
}
const env = requireEnv(
  arg ? ["LASNA_RPC_URL", "DEPLOYER_KEYSTORE_PATH", "KEYSTORE_PASSWORD_FILE"] : ["LASNA_RPC_URL"],
);
const manifest = loadManifest(
  resolve(process.env.DEPLOYMENT_MANIFEST || "deployments/testnet.json"),
);
const lasna = liveChain(LASNA_ID, env.LASNA_RPC_URL!);
const coordinator = manifest.lasna.coordinator.address as Address;

const state = async () => {
  const [enabled, lastCronAt, debt] = await Promise.all([
    lasna.pub.readContract({
      address: coordinator,
      abi: invoiceCoordinatorAbi,
      functionName: "cronEnabled",
    }) as Promise<boolean>,
    lasna.pub.readContract({
      address: coordinator,
      abi: invoiceCoordinatorAbi,
      functionName: "lastCronAt",
    }) as Promise<bigint>,
    lasna.pub.readContract({
      address: coordinator,
      abi: invoiceCoordinatorAbi,
      functionName: "debt",
    }) as Promise<bigint>,
  ]);
  const last = lastCronAt > 0n ? new Date(Number(lastCronAt) * 1000).toISOString() : "never";
  console.log(
    `cron ${enabled ? "on" : "off"} (${manifest.lasna.cron.interval}); last wakeup ${last}; debt ${formatEther(debt)} lREACT`,
  );
  return { enabled, debt };
};

const now = await state();
if (!arg) process.exit(0);
const want = arg === "on";
if (now.enabled === want) {
  console.log("No change needed.");
  process.exit(0);
}
if (want && now.debt > 0n)
  console.log(
    `Note: switching on covers the ${formatEther(now.debt)} lREACT debt from the coordinator's balance; fund it first if this fails (depositTo on ${LASNA.systemContract}).`,
  );
const owner = readKeystore(
  resolve(env.DEPLOYER_KEYSTORE_PATH!),
  readFileSync(env.KEYSTORE_PASSWORD_FILE!, "utf8").trim(),
);
const wallet = lasna.wallet(owner);
// The Lasna RPC rejects a transaction whose gas limit times maxFeePerGas exceeds 1 lREACT.
const gas = 200_000n;
const fees = await lasna.pub.estimateFeesPerGas();
const cap = 950_000_000_000_000_000n / gas;
const maxFeePerGas = fees.maxFeePerGas > cap ? cap : fees.maxFeePerGas;
const hash = await wallet.writeContract({
  account: owner,
  chain: wallet.chain,
  address: coordinator,
  abi: invoiceCoordinatorAbi,
  functionName: "setCronEnabled",
  args: [want],
  gas,
  maxFeePerGas,
  maxPriorityFeePerGas:
    fees.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : fees.maxPriorityFeePerGas,
});
const r = await lasna.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
if (r.status !== "success") throw new Error(`setCronEnabled(${want}) reverted: ${hash}`);
console.log(`setCronEnabled(${want}) in ${hash}`);
await state();
