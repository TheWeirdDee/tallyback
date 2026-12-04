import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Address, type PublicClient, keccak256 } from "viem";
import { CALLBACK_GAS, PAYMENT_CHAINS } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { invoiceCoordinatorAbi, invoiceEscrowAbi } from "@tallyback/shared/abi";
import { type DeployChain, runDeploy, type DeployOptions } from "../../../scripts/lib/deploy";
import { startDevChains, type DevChains } from "../src";

let dc: DevChains;
let dir: string;

beforeAll(async () => {
  dc = await startDevChains();
  dir = mkdtempSync(join(tmpdir(), "tb-deploy-"));
}, 60_000);
afterAll(async () => {
  await dc?.stopAll();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const asChain = (c: DevChains["base"], pubOverride?: PublicClient): DeployChain => ({
  chainId: c.chainId,
  name: String(c.wallet.chain?.name),
  pub: pubOverride ?? c.pub,
  wallet: () => c.wallet,
});

function options(name: string, over: Partial<DeployOptions> = {}): DeployOptions {
  return {
    chains: { base: asChain(dc.base), unichain: asChain(dc.unichain), lasna: asChain(dc.lasna) },
    deployer: dc.accounts.deployer,
    operator: dc.accounts.operator.address,
    kind: "isolated-test",
    params: {
      minDurationSeconds: 600,
      maxDurationSeconds: 30 * 86_400,
      maxActiveInvoices: 100,
      maxRegistrationsPerDay: 10,
      cron: "cron100",
    },
    limits: { maxLiabilityRaw: 1_000_000n * 1_000_000n, maxDepositsPerInvoice: 20 },
    fund: { lreact: 10n ** 17n, escrowNative: 10n ** 16n, method: "transfer" },
    gasProfile: { ...CALLBACK_GAS },
    statePath: join(dir, `${name}.state.json`),
    manifestPath: join(dir, `${name}.manifest.json`),
    commit: "0".repeat(40),
    artifactsDir: resolve(__dirname, "../../contracts/out"),
    rpcPublicRefs: {
      base: "https://sepolia.base.org",
      unichain: "https://sepolia.unichain.org",
      lasna: "https://lasna-rpc.rnk.dev/",
    },
    ...over,
  };
}

describe("deploy script", () => {
  it("dry run checks everything and sends nothing", async () => {
    const o = options("dry", { dryRun: true });
    const nonce = await dc.lasna.pub.getTransactionCount({ address: dc.accounts.deployer.address });
    expect(await runDeploy(o)).toBeNull();
    expect(await dc.lasna.pub.getTransactionCount({ address: dc.accounts.deployer.address })).toBe(
      nonce,
    );
    expect(existsSync(o.statePath)).toBe(false);
    expect(existsSync(o.manifestPath)).toBe(false);
  });

  it("preflight rejects a wrong chain id and an under-funded deployer", async () => {
    const wrong = { ...asChain(dc.base), chainId: 1 };
    await expect(
      runDeploy(
        options("wrong", {
          chains: { base: wrong, unichain: asChain(dc.unichain), lasna: asChain(dc.lasna) },
        }),
      ),
    ).rejects.toThrow(/expected 1/);
    await expect(
      runDeploy(
        options("poor", { fund: { lreact: 10n ** 30n, escrowNative: 0n, method: "transfer" } }),
      ),
    ).rejects.toThrow(/needs at least/);
  });

  it("interrupted after broadcast then resumed: no second deployment, same addresses", async () => {
    const o = options("resume");
    // Crash while waiting for the third Lasna receipt: the signed transaction is already persisted and
    // mined, exactly like a process killed between broadcast and bookkeeping.
    const real = dc.lasna.pub;
    let waits = 0;
    const crashing = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "waitForTransactionReceipt") {
          return async (args: never) => {
            if (++waits === 3) throw new Error("simulated crash after broadcast");
            return (target.waitForTransactionReceipt as (a: never) => Promise<unknown>)(args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const first = options("resume", {
      chains: {
        base: asChain(dc.base),
        unichain: asChain(dc.unichain),
        lasna: asChain(dc.lasna, crashing as PublicClient),
      },
    });
    await expect(runDeploy(first)).rejects.toThrow(/simulated crash/);
    const state1 = JSON.parse(readFileSync(o.statePath, "utf8")) as {
      steps: Record<string, { tx?: string; done?: boolean; raw?: string }>;
    };
    const crashedStep = Object.entries(state1.steps).find(([, s]) => s.raw && !s.done)!;
    expect(crashedStep[1].tx).toBe(keccak256(crashedStep[1].raw as `0x${string}`));
    // The crash happened between broadcast and receipt. Let the broadcast transaction be mined before
    // taking the baseline, otherwise a slow block makes it look like the resume sent it a second time.
    await dc.lasna.pub.waitForTransactionReceipt({ hash: crashedStep[1].tx as `0x${string}` });
    const nonceBefore = await dc.lasna.pub.getTransactionCount({
      address: dc.accounts.deployer.address,
    });

    const manifest = (await runDeploy(o))!;
    expect(manifest).toBeTruthy();
    // The crashed step (freeze) was already mined, so resuming sent nothing for it: the Lasna nonce rose
    // only by the one remaining step (funding), never by a duplicate of the crashed one.
    const nonceAfter = await dc.lasna.pub.getTransactionCount({
      address: dc.accounts.deployer.address,
    });
    expect(nonceAfter - nonceBefore).toBe(1);
    const state2 = JSON.parse(readFileSync(o.statePath, "utf8")) as {
      steps: Record<string, { done?: boolean }>;
    };
    expect(Object.values(state2.steps).every((s) => s.done)).toBe(true);
    expect(manifest.lasna.coordinator.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it("writes a valid manifest, wires the contracts correctly, and refuses to overwrite it", async () => {
    // One limit differs from the constructor default, so the deploy must apply it on chain.
    const o = options("full", { gasProfile: { ...CALLBACK_GAS, prepare: 700_000 } });
    const m = (await runDeploy(o))!;
    expect(loadManifest(o.manifestPath).deploymentId).toBe(m.deploymentId);
    expect(m.kind).toBe("isolated-test");
    expect(m.base.token.address).toBe(PAYMENT_CHAINS[0].usdc);
    expect(m.lasna.cron.interval).toBe("cron100");
    expect(m.lasna.limits.minDurationSeconds).toBe(600);

    // Registry frozen with the deployed escrows; escrows bound to this coordinator and the real proxies.
    const coord = m.lasna.coordinator.address as Address;
    const frozen = await dc.lasna.pub.readContract({
      address: coord,
      abi: invoiceCoordinatorAbi,
      functionName: "registryFrozen",
    });
    expect(frozen).toBe(true);
    const gasOf = (kind: number) =>
      dc.lasna.pub.readContract({
        address: coord,
        abi: invoiceCoordinatorAbi,
        functionName: "callbackGas",
        args: [BigInt(kind)],
      });
    expect(await gasOf(1)).toBe(700_000n);
    expect(await gasOf(2)).toBe(BigInt(CALLBACK_GAS.open));
    expect(m.gasProfile.prepare).toBe(700_000);
    const cfg0 = (await dc.lasna.pub.readContract({
      address: coord,
      abi: invoiceCoordinatorAbi,
      functionName: "chainConfig",
      args: [0],
    })) as { escrow: string };
    expect(cfg0.escrow.toLowerCase()).toBe(m.base.escrow.address.toLowerCase());
    for (const [c, mc, def] of [
      [dc.base, m.base, PAYMENT_CHAINS[0]],
      [dc.unichain, m.unichain, PAYMENT_CHAINS[1]],
    ] as const) {
      const esc = mc.escrow.address as Address;
      expect(
        (
          (await c.pub.readContract({
            address: esc,
            abi: invoiceEscrowAbi,
            functionName: "_CALLBACK_SENDER",
          })) as string
        ).toLowerCase(),
      ).toBe(coord.toLowerCase());
      expect(
        (
          (await c.pub.readContract({
            address: esc,
            abi: invoiceEscrowAbi,
            functionName: "_SERVICE_PROVIDER",
          })) as string
        ).toLowerCase(),
      ).toBe(def.callbackProxy.toLowerCase());
      expect(
        (
          (await c.pub.readContract({
            address: esc,
            abi: invoiceEscrowAbi,
            functionName: "TOKEN",
          })) as string
        ).toLowerCase(),
      ).toBe(def.usdc.toLowerCase());
      expect(await c.pub.getBalance({ address: esc })).toBe(10n ** 16n);
      expect(mc.escrow.runtimeCodeHash).toBe(keccak256((await c.pub.getCode({ address: esc }))!));
    }
    expect(await dc.lasna.pub.getBalance({ address: coord })).toBe(10n ** 17n);

    await expect(runDeploy(o)).rejects.toThrow(/refusing to replace/);
  });
});
