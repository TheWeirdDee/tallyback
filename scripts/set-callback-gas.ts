/**
 * pnpm contracts:callback-gas [--apply]
 *
 * Compares the deployed coordinator's per-kind callback gas limits with CALLBACK_GAS and, with --apply,
 * raises them through `setCallbackGas` (owner or operator; this uses the deployer keystore, which is the
 * owner). Then records the applied limits in the manifest's gasProfile. Payloads, recipients and amounts
 * are never affected: the limit only decides whether the relayer's delivery has enough gas.
 *
 * Why: the relayer sends each delivery with the callback gas limit as the whole transaction gas, and the
 * callback proxy keeps about 178k of it. The first testnet deployment used 250k to 350k limits, so every
 * escrow callback ran out of gas inside the proxy (CallbackFailure) and invoices never left PREPARING.
 *
 * Without --apply it only reads and prints. Variables: LASNA_RPC_URL, DEPLOYER_KEYSTORE_PATH,
 * KEYSTORE_PASSWORD_FILE, and optionally DEPLOYMENT_MANIFEST (default deployments/testnet.json).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Address } from "viem";
import { CALLBACK_GAS, CALLBACK_GAS_KIND, LASNA_ID } from "@tallyback/shared";
import { invoiceCoordinatorAbi } from "@tallyback/shared/abi";
import { loadManifest } from "@tallyback/shared/node";
import { readKeystore } from "./lib/keystore";
import { flag, loadDotEnv, requireEnv } from "./lib/env";
import { liveChain } from "./lib/live";

loadDotEnv();
const apply = flag("apply");
const env = requireEnv(
  apply ? ["LASNA_RPC_URL", "DEPLOYER_KEYSTORE_PATH", "KEYSTORE_PASSWORD_FILE"] : ["LASNA_RPC_URL"],
);
const manifestPath = resolve(process.env.DEPLOYMENT_MANIFEST || "deployments/testnet.json");
const manifest = loadManifest(manifestPath);
const lasna = liveChain(LASNA_ID, env.LASNA_RPC_URL!);
const coordinator = manifest.lasna.coordinator.address as Address;

const keys = Object.keys(CALLBACK_GAS_KIND) as (keyof typeof CALLBACK_GAS_KIND)[];
const current = new Map<string, bigint>();
for (const key of keys) {
  current.set(
    key,
    (await lasna.pub.readContract({
      address: coordinator,
      abi: invoiceCoordinatorAbi,
      functionName: "callbackGas",
      args: [BigInt(CALLBACK_GAS_KIND[key])],
    })) as bigint,
  );
}
const changes = keys.filter((k) => current.get(k)! !== BigInt(CALLBACK_GAS[k]));
for (const k of keys) {
  const mark = changes.includes(k) ? `-> ${CALLBACK_GAS[k]}` : "(ok)";
  console.log(`${k.padEnd(12)} ${String(current.get(k)).padStart(9)} ${mark}`);
}
if (changes.length === 0) {
  console.log("All callback gas limits already match.");
} else if (!apply) {
  console.log("Read only. Re-run with --apply to send setCallbackGas from the owner.");
  process.exit(0);
}

if (changes.length > 0) {
  const owner = readKeystore(
    resolve(env.DEPLOYER_KEYSTORE_PATH!),
    readFileSync(env.KEYSTORE_PASSWORD_FILE!, "utf8").trim(),
  );
  const wallet = lasna.wallet(owner);
  for (const k of changes) {
    // The Lasna RPC rejects a transaction whose gas limit times maxFeePerGas exceeds 1 lREACT.
    const gas = 120_000n;
    const fees = await lasna.pub.estimateFeesPerGas();
    const cap = 950_000_000_000_000_000n / gas;
    const maxFeePerGas = fees.maxFeePerGas > cap ? cap : fees.maxFeePerGas;
    const maxPriorityFeePerGas =
      fees.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : fees.maxPriorityFeePerGas;
    const hash = await wallet.writeContract({
      account: owner,
      chain: wallet.chain,
      address: coordinator,
      abi: invoiceCoordinatorAbi,
      functionName: "setCallbackGas",
      args: [CALLBACK_GAS_KIND[k], BigInt(CALLBACK_GAS[k])],
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas,
    });
    const r = await lasna.pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (r.status !== "success") throw new Error(`setCallbackGas(${k}) reverted: ${hash}`);
    console.log(`${k}: set to ${CALLBACK_GAS[k]} in ${hash}`);
  }
}

// Record what is now live. The manifest is otherwise immutable; only gasProfile describes tunable state.
const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
const profile = raw.gasProfile as Record<string, unknown>;
const live = Object.fromEntries(keys.map((k) => [k, CALLBACK_GAS[k]]));
if (keys.some((k) => profile[k] !== live[k])) {
  raw.gasProfile = {
    ...live,
    measuredAt: new Date().toISOString(),
    note: "Raised on chain with setCallbackGas: measured escrow gas x1.5 plus the ~178k callback proxy overhead.",
  };
  writeFileSync(manifestPath, JSON.stringify(raw, null, 2) + "\n");
  console.log(`gasProfile updated in ${manifestPath}`);
}
