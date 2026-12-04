import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evidenceRunSchema } from "@tallyback/shared";
import { Transport, startDevnet, type Devnet } from "../src";
import { devRig } from "../../../scripts/lib/rigs";
import { compareRuntimeCode, loadArtifact } from "../../../scripts/lib/code-match";
import { verifyRun } from "../../../scripts/lib/verify-evidence";
import { ALL_SCENARIOS, runScenario, type ScenarioName } from "../../../scripts/lib/scenarios";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";

let dn: Devnet;
let tx: Transport;
const USDC = 1_000_000n;

beforeAll(async () => {
  dn = await startDevnet({ minDurationSeconds: 60, maxRegistrationsPerDay: 100 });
  tx = new Transport(dn);
  await tx.start();
  for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID]) {
    for (const p of [dn.accounts.payerA, dn.accounts.payerB])
      await dn.fundPayer(id, p.address, 1_000n * USDC);
  }
}, 120_000);
afterAll(async () => {
  await tx?.stop();
  await dn?.stop();
});

describe("keystores", () => {
  it("round-trips an encrypted key, rejects a wrong password and refuses to overwrite", async () => {
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { readKeystore, writeKeystore } = await import("../../../scripts/lib/keystore");
    const dir = mkdtempSync(join(tmpdir(), "tb-ks-"));
    const path = join(dir, "w");
    const address = writeKeystore(path, "correct horse", 1024);
    expect(readKeystore(path, "correct horse").address).toBe(address);
    expect(() => readKeystore(path, "wrong")).toThrow(/wrong keystore password/);
    expect(() => writeKeystore(path, "x", 1024)).toThrow();
    expect(readFileSync(path, "utf8")).not.toMatch(/0x[0-9a-f]{64}/i);
  });
});

describe("deployed code matches this repository", () => {
  it("equals the compiler output with immutables masked, and a changed byte is detected", async () => {
    const out = fileURLToPath(new URL("../../contracts/out", import.meta.url));
    const esc = loadArtifact(out, "InvoiceEscrow", "InvoiceEscrow");
    const code = await dn.base.pub.getCode({
      address: dn.manifest.base.escrow.address as `0x${string}`,
    });
    expect(compareRuntimeCode(code, esc).matches).toBe(true);
    const coord = loadArtifact(out, "InvoiceCoordinator", "InvoiceCoordinator");
    expect(
      compareRuntimeCode(
        await dn.lasna.pub.getCode({
          address: dn.manifest.lasna.coordinator.address as `0x${string}`,
        }),
        coord,
      ).matches,
    ).toBe(true);
    // The wrong contract at an address does not match.
    expect(compareRuntimeCode(code, coord).matches).toBe(false);
    const tampered = (code!.slice(0, 200) +
      (code![200] === "0" ? "1" : "0") +
      code!.slice(201)) as `0x${string}`;
    expect(compareRuntimeCode(tampered, esc).matches).toBe(false);
    expect(compareRuntimeCode("0x", esc).reason).toBe("no code at the address");
  });
});

describe("scenario library on the isolated harness", () => {
  for (const name of ALL_SCENARIOS) {
    it(`${name}: passes, and the record validates against the evidence schema`, async () => {
      const run = await runScenario(devRig(dn, tx), name as ScenarioName);
      expect(run.failures, JSON.stringify(run.failures)).toEqual([]);
      expect(run.status).toBe("passed");
      expect(run.kind).toBe("isolated-test");
      expect(evidenceRunSchema.safeParse(run).success).toBe(true);
      // Every step is a real transaction with a block hash, and the trace is not empty.
      expect(run.steps.length).toBeGreaterThan(3);
      expect(run.steps.every((s) => /^0x[0-9a-f]{64}$/.test(s.blockHash))).toBe(true);
      if (name !== "cancel" && name !== "expiry") {
        expect(run.steps.some((s) => s.role === "decision")).toBe(true);
        expect(run.steps.some((s) => s.role === "destination")).toBe(true);
        expect(run.steps.some((s) => s.role === "ack")).toBe(true);
      }
    }, 180_000);
  }

  it("the independent verifier confirms a real record and rejects a tampered one", async () => {
    const rig = devRig(dn, tx);
    const run = await runScenario(rig, "excess");
    const clients = Object.fromEntries(
      Object.entries(rig.clients).map(([id, c]) => [Number(id), c.pub]),
    );
    const ok = await verifyRun(run, clients, { allowIsolated: true });
    expect(ok.problems).toEqual([]);
    expect(ok.checked).toBeGreaterThan(3);
    // Without the allowance, a harness record is refused as evidence.
    expect((await verifyRun(run, clients)).problems.join(" ")).toMatch(/isolated-test/);

    const wrongHash = structuredClone(run);
    wrongHash.steps[1]!.blockHash = ("0x" + "ab".repeat(32)) as `0x${string}`;
    expect(
      (await verifyRun(wrongHash, clients, { allowIsolated: true })).problems.join(" "),
    ).toMatch(/block hash differs/);

    const wrongAmount = structuredClone(run);
    const k = Object.keys(wrongAmount.expected.merchantReceivedRaw)[0]!;
    wrongAmount.expected.merchantReceivedRaw[k] = "1";
    const bad = await verifyRun(wrongAmount, clients, { allowIsolated: true });
    expect(bad.ok).toBe(false);
    expect(bad.problems.join(" ")).toMatch(/record expects 1/);

    const wrongField = structuredClone(run);
    const ev = wrongField.steps.find((s) => s.event === "OperationApplied")!;
    ev.fields = { ...ev.fields!, amount: "999" };
    expect(
      (await verifyRun(wrongField, clients, { allowIsolated: true })).problems.join(" "),
    ).toMatch(/field amount/);
  }, 120_000);

  it("the verifier counts a re-emitted operation result once", async () => {
    // reemit-replay repeats the release's OperationApplied event without moving tokens again. Summing
    // every event made the verifier report the release twice (live record of 2026-12-03).
    const rig = devRig(dn, tx);
    const run = await runScenario(rig, "reemit-replay");
    expect(run.status).toBe("passed");
    const clients = Object.fromEntries(
      Object.entries(rig.clients).map(([id, c]) => [Number(id), c.pub]),
    );
    const applied = run.steps.filter(
      (s) => s.event === "OperationApplied" && String(s.fields?.kind) === "4",
    );
    expect(applied.length).toBe(2);
    expect(String(applied[0]!.fields!.opId)).toBe(String(applied[1]!.fields!.opId));
    expect((await verifyRun(run, clients, { allowIsolated: true })).problems).toEqual([]);
  }, 180_000);

  it("merchant mode returns the received USDC and still checks balances relative to the start", async () => {
    const rig = devRig(dn, tx);
    rig.recipientMode = "merchant";
    const bal = async (id: number) =>
      dn.chainOf(id).pub.readContract({
        address:
          id === BASE_SEPOLIA_ID
            ? (dn.manifest.base.token.address as `0x${string}`)
            : (dn.manifest.unichain.token.address as `0x${string}`),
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
        args: [dn.accounts.merchant.address],
      });
    for (const name of ["normal-base", "competing-deposits", "callback-recovery"] as const) {
      const b0 = [await bal(BASE_SEPOLIA_ID), await bal(UNICHAIN_SEPOLIA_ID)];
      const run = await runScenario(rig, name);
      expect(run.failures, JSON.stringify(run.failures)).toEqual([]);
      expect(run.status).toBe("passed");
      expect(run.notes, "notes").toBeNull();
      expect(run.steps.some((s) => s.role === "funding")).toBe(true);
      // After the run the merchant wallet is back where it started.
      expect([await bal(BASE_SEPOLIA_ID), await bal(UNICHAIN_SEPOLIA_ID)]).toEqual(b0);
    }
  }, 180_000);

  it("competing-deposits records a genuine race with two deposits and one winner", async () => {
    const run = await runScenario(devRig(dn, tx), "competing-deposits");
    expect(run.depositIds).toHaveLength(2);
    expect(run.conditions.bothDepositsInEscrowBeforeDecision).toBe(true);
    const decisions = run.steps.filter((s) => s.role === "decision");
    expect(decisions).toHaveLength(2);
    expect(
      decisions.filter((s) => s.fields?.decision === "1" || s.fields?.decision === 1),
    ).toHaveLength(1);
  }, 180_000);

  it("fails loudly, and records the failure, when the allocation does not hold", async () => {
    const rig = devRig(dn, tx);
    rig.timeoutMs = 3000;
    // No observer: nothing can settle, so the run must fail rather than report success.
    tx.holdObserve = true;
    try {
      const run = await runScenario(rig, "normal-base");
      expect(run.status).toBe("failed");
      expect(run.failures[0]!.reason).toMatch(/Timed out/);
    } finally {
      tx.holdObserve = false;
    }
  }, 60_000);
});
