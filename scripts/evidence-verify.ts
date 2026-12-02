/**
 * pnpm evidence:verify [files or directories...] [--allow-isolated]
 *
 * Re-checks recorded runs against the live chains using only public RPC endpoints (BASE_RPC_URL,
 * UNICHAIN_RPC_URL, LASNA_RPC_URL; the public defaults are used when unset). It does not trust this
 * repository's database, API or website. Exits non-zero if any record fails.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  BASE_SEPOLIA_ID,
  LASNA,
  LASNA_ID,
  PAYMENT_CHAINS,
  UNICHAIN_SEPOLIA_ID,
} from "@tallyback/shared";
import { flag, loadDotEnv } from "./lib/env";
import { liveChains } from "./lib/live";
import { verifyRun } from "./lib/verify-evidence";

loadDotEnv();
const c = liveChains({
  BASE_RPC_URL: process.env.BASE_RPC_URL ?? PAYMENT_CHAINS[0].publicRpc,
  UNICHAIN_RPC_URL: process.env.UNICHAIN_RPC_URL ?? PAYMENT_CHAINS[1].publicRpc,
  LASNA_RPC_URL: process.env.LASNA_RPC_URL ?? LASNA.publicRpc,
});
const clients = {
  [BASE_SEPOLIA_ID]: c.base.pub,
  [UNICHAIN_SEPOLIA_ID]: c.unichain.pub,
  [LASNA_ID]: c.lasna.pub,
};

const targets = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (targets.length === 0) targets.push("evidence/runs");
const files: string[] = [];
for (const t of targets) {
  const p = resolve(t);
  if (!existsSync(p)) {
    console.error(`Not found: ${t}`);
    process.exit(2);
  }
  if (statSync(p).isDirectory())
    for (const f of readdirSync(p)
      .filter((x) => x.endsWith(".json"))
      .sort())
      files.push(join(p, f));
  else files.push(p);
}
if (files.length === 0) {
  console.log("No evidence records to verify.");
  process.exit(0);
}
let bad = 0;
for (const f of files) {
  const out = await verifyRun(JSON.parse(readFileSync(f, "utf8")), clients, {
    allowIsolated: flag("allow-isolated"),
  });
  console.log(`${out.ok ? "PASS" : "FAIL"}  ${out.runId}  (${out.checked} transactions re-read)`);
  for (const p of out.problems) console.log(`      ${p}`);
  if (!out.ok) bad++;
}
console.log(`\n${files.length - bad} of ${files.length} records verified.`);
process.exit(bad ? 1 : 0);
