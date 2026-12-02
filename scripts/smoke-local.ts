/**
 * pnpm smoke:local [--scenario <name|all>]
 *
 * Runs the same scenarios as `smoke:live` against the isolated local harness (Anvil chains with test
 * doubles). Records are written to .dev/evidence and marked `isolated-test`: useful for checking the
 * scenario code and the verifier, never evidence about the public networks.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";
import { Transport, startDevnet } from "@tallyback/devnet";
import { opt } from "./lib/env";
import { devRig } from "./lib/rigs";
import { ALL_SCENARIOS, runScenario, type ScenarioName } from "./lib/scenarios";

const dn = await startDevnet({ minDurationSeconds: 60, maxRegistrationsPerDay: 200 });
const tx = new Transport(dn);
await tx.start();
for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID])
  for (const p of [dn.accounts.payerA, dn.accounts.payerB])
    await dn.fundPayer(id, p.address, 1_000_000_000n);
const pick = opt("scenario", "all")!;
const names: ScenarioName[] = pick === "all" ? ALL_SCENARIOS : (pick.split(",") as ScenarioName[]);
const out = resolve(".dev/evidence");
mkdirSync(out, { recursive: true });
let failed = 0;
try {
  for (const name of names) {
    const run = await runScenario(
      devRig(dn, tx, (m) => console.log(`  ${m}`)),
      name,
    );
    writeFileSync(resolve(out, `${run.runId}.json`), JSON.stringify(run, null, 2) + "\n");
    console.log(`${run.status.toUpperCase().padEnd(7)} ${name}  ${run.runId}`);
    for (const f of run.failures) console.log(`   failure: ${f.reason}`);
    if (run.status !== "passed") failed++;
  }
} finally {
  await tx.stop();
  await dn.stop();
}
process.exit(failed ? 1 : 0);
