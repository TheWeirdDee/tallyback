/**
 * pnpm contracts:deploy [--dry-run]
 *
 * Deploys to Reactive Lasna, Base Sepolia and Unichain Sepolia using the deployer keystore. Spends test
 * funds, so it is never run by setup, tests or CI. Variables (see .env.example): BASE_RPC_URL,
 * UNICHAIN_RPC_URL, LASNA_RPC_URL, DEPLOYER_KEYSTORE_PATH, KEYSTORE_PASSWORD_FILE, OPERATOR_ADDRESS.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getAddress, parseEther } from "viem";
import { readKeystore } from "./lib/keystore";
import { flag, loadDotEnv, opt, requireEnv } from "./lib/env";
import { liveChains } from "./lib/live";
import { runDeploy } from "./lib/deploy";

loadDotEnv();
const env = requireEnv([
  "BASE_RPC_URL",
  "UNICHAIN_RPC_URL",
  "LASNA_RPC_URL",
  "DEPLOYER_KEYSTORE_PATH",
  "KEYSTORE_PASSWORD_FILE",
  "OPERATOR_ADDRESS",
]);
const deployer = readKeystore(
  resolve(env.DEPLOYER_KEYSTORE_PATH!),
  readFileSync(env.KEYSTORE_PASSWORD_FILE!, "utf8").trim(),
);
const chains = liveChains({
  BASE_RPC_URL: env.BASE_RPC_URL!,
  UNICHAIN_RPC_URL: env.UNICHAIN_RPC_URL!,
  LASNA_RPC_URL: env.LASNA_RPC_URL!,
});

const commit = execSync("git rev-parse HEAD").toString().trim();
const dirty = execSync("git status --porcelain").toString().trim();
if (dirty && !flag("allow-dirty")) {
  console.error(
    "The working tree has uncommitted changes. The manifest records the source commit, so commit first (or pass --allow-dirty for a dry run).",
  );
  process.exit(1);
}

const manifest = await runDeploy({
  chains,
  deployer,
  operator: getAddress(env.OPERATOR_ADDRESS!),
  kind: "testnet",
  params: {
    // Public minimum is 10 minutes (PRD 3.2). Cron100 is the starting point; measure before changing.
    minDurationSeconds: 600,
    maxDurationSeconds: 30 * 86_400,
    maxActiveInvoices: 100,
    maxRegistrationsPerDay: 10,
    cron: opt("cron", "cron100") as "cron10" | "cron100" | "cron1000",
  },
  limits: { maxLiabilityRaw: 1_000_000n * 1_000_000n, maxDepositsPerInvoice: 20 },
  fund: {
    lreact: parseEther(opt("fund-lreact", "5")!),
    escrowNative: parseEther(opt("fund-escrow-eth", "0.005")!),
    method: "depositTo",
  },
  gasProfile: {
    prepare: 300_000,
    open: 250_000,
    close: 250_000,
    release: 350_000,
    refund: 350_000,
    pauseIntake: 200_000,
  },
  statePath: resolve("deployments/.deploy-state.json"),
  manifestPath: resolve("deployments/testnet.json"),
  commit,
  artifactsDir: resolve("packages/contracts/out"),
  rpcPublicRefs: {
    base: "https://sepolia.base.org",
    unichain: "https://sepolia.unichain.org",
    lasna: "https://lasna-rpc.rnk.dev/",
  },
  dryRun: flag("dry-run"),
  log: (l) => console.log(l),
});
if (manifest) {
  console.log(`\nDeployment ${manifest.deploymentId} complete.`);
  console.log(`  Coordinator (Lasna):   ${manifest.lasna.coordinator.address}`);
  console.log(`  Escrow (Base):         ${manifest.base.escrow.address}`);
  console.log(`  Escrow (Unichain):     ${manifest.unichain.escrow.address}`);
  console.log("Next: pnpm contracts:verify");
}
