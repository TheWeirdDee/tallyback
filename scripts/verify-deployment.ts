/**
 * pnpm contracts:verify [--manifest deployments/testnet.json] [--sourcify] [--write]
 *
 * Checks every deployed contract in the manifest against this repository, read-only:
 *  1. the runtime code on chain equals the compiler output (immutable slots masked) and the manifest's
 *     recorded code hash,
 *  2. with --sourcify, asks Sourcify (through forge) to verify the source, and records the result.
 * --write stores the outcome in the manifest's verification fields. Nothing is ever marked verified
 * without a passing check.
 */
import { execFileSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Address } from "viem";
import { LASNA, LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { flag, loadDotEnv, opt } from "./lib/env";
import { liveChains } from "./lib/live";
import { compareRuntimeCode, loadArtifact } from "./lib/code-match";

loadDotEnv();
const manifestPath = resolve(opt("manifest", "deployments/testnet.json")!);
const manifest = loadManifest(manifestPath);
const chains = liveChains({
  BASE_RPC_URL: process.env.BASE_RPC_URL ?? PAYMENT_CHAINS[0].publicRpc,
  UNICHAIN_RPC_URL: process.env.UNICHAIN_RPC_URL ?? PAYMENT_CHAINS[1].publicRpc,
  LASNA_RPC_URL: process.env.LASNA_RPC_URL ?? LASNA.publicRpc,
});
const out = resolve("packages/contracts/out");

const targets = [
  {
    label: "InvoiceCoordinator on Reactive Lasna",
    rec: manifest.lasna.coordinator,
    chain: chains.lasna,
    chainId: LASNA_ID,
    file: "InvoiceCoordinator",
    path: "src/reactive/InvoiceCoordinator.sol:InvoiceCoordinator",
  },
  {
    label: "InvoiceEscrow on Base Sepolia",
    rec: manifest.base.escrow,
    chain: chains.base,
    chainId: PAYMENT_CHAINS[0].id,
    file: "InvoiceEscrow",
    path: "src/escrow/InvoiceEscrow.sol:InvoiceEscrow",
  },
  {
    label: "InvoiceEscrow on Unichain Sepolia",
    rec: manifest.unichain.escrow,
    chain: chains.unichain,
    chainId: PAYMENT_CHAINS[1].id,
    file: "InvoiceEscrow",
    path: "src/escrow/InvoiceEscrow.sol:InvoiceEscrow",
  },
];

let bad = 0;
for (const t of targets) {
  const art = loadArtifact(out, t.file, t.file);
  const code = await t.chain.pub.getCode({ address: t.rec.address as Address });
  const m = compareRuntimeCode(code, art);
  const hashOk = m.onchainCodeHash.toLowerCase() === t.rec.runtimeCodeHash.toLowerCase();
  console.log(`${m.matches && hashOk ? "MATCH " : "DIFFER"}  ${t.label}  ${t.rec.address}`);
  if (!m.matches) console.log(`        ${m.reason}`);
  if (!hashOk) console.log("        on-chain code hash differs from the manifest");
  let status: "verified" | "unverified" | "unavailable" = "unverified";
  let note: string | null =
    m.matches && hashOk
      ? "Runtime code equals this repository's compiler output."
      : (m.reason ?? "Code hash differs from the manifest.");
  let url: string | null = null;
  if (m.matches && hashOk && flag("sourcify")) {
    try {
      const res = execFileSync(
        "forge",
        [
          "verify-contract",
          t.rec.address,
          t.path,
          "--chain-id",
          String(t.chainId),
          "--verifier",
          "sourcify",
          "--watch",
        ],
        {
          cwd: "packages/contracts",
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 240_000,
        },
      );
      status = "verified";
      url = `https://repo.sourcify.dev/${t.chainId}/${t.rec.address}`;
      note = "Source verified on Sourcify.";
      console.log("        Sourcify: verified");
      void res;
    } catch (e) {
      status = "unavailable";
      note = "Sourcify verification did not complete; the bytecode match above still holds.";
      console.log(`        Sourcify: ${e instanceof Error ? e.message.split("\n")[0] : "failed"}`);
    }
  }
  if (!(m.matches && hashOk)) bad++;
  if (flag("write")) {
    t.rec.verification = {
      status: status === "verified" ? "verified" : status,
      verifier: status === "verified" ? "sourcify" : null,
      url,
      checkedAt: new Date().toISOString(),
      note,
    };
  }
}
if (flag("write")) {
  const tmp = `${manifestPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n");
  renameSync(tmp, manifestPath);
  console.log(`\nWrote verification results to ${manifestPath}`);
}
process.exit(bad ? 1 : 0);
