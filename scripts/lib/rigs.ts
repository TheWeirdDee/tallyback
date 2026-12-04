import { execSync } from "node:child_process";
import type { Account } from "viem";
import {
  BASE_SEPOLIA_ID,
  LASNA_ID,
  UNICHAIN_SEPOLIA_ID,
  type DeploymentManifest,
} from "@tallyback/shared";
import type { Devnet, Transport } from "@tallyback/devnet";
import type { LiveChain } from "./live";
import type { Rig } from "./scenarios";

export function gitCommit(): string {
  return execSync("git rev-parse HEAD").toString().trim();
}

/** A rig over the public testnets: real RPC endpoints and real keystore wallets. */
export function liveRig(args: {
  manifest: DeploymentManifest;
  chains: { base: LiveChain; unichain: LiveChain; lasna: LiveChain };
  merchant: Account;
  payerA: Account;
  payerB: Account;
  caller: Account;
  admin?: Account;
  log(message: string): void;
}): Rig {
  const { chains } = args;
  return {
    kind: "live-testnet",
    manifest: args.manifest,
    commitSha: args.manifest.sourceCommit,
    clients: {
      [BASE_SEPOLIA_ID]: { pub: chains.base.pub, wallet: chains.base.wallet },
      [UNICHAIN_SEPOLIA_ID]: { pub: chains.unichain.pub, wallet: chains.unichain.wallet },
      [LASNA_ID]: { pub: chains.lasna.pub, wallet: chains.lasna.wallet },
    },
    merchant: args.merchant,
    payerA: args.payerA,
    payerB: args.payerB,
    caller: args.caller,
    admin: args.admin,
    minDurationSeconds: args.manifest.lasna.limits.minDurationSeconds,
    pollMs: 2000,
    // Reactive transport and the public RPCs can take minutes; a longer wait is not a failure.
    timeoutMs: 15 * 60_000,
    log: args.log,
  };
}

/** A rig over the isolated local harness. Its records are marked `isolated-test` and are never live evidence. */
export function devRig(dn: Devnet, tx: Transport, log: (m: string) => void = () => undefined): Rig {
  const clients = Object.fromEntries(
    [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID, LASNA_ID].map((id) => {
      const c = dn.chainOf(id);
      return [id, { pub: c.pub, wallet: () => c.wallet }];
    }),
  );
  return {
    kind: "isolated-test",
    manifest: dn.manifest,
    commitSha: dn.manifest.sourceCommit,
    clients,
    merchant: dn.accounts.merchant,
    payerA: dn.accounts.payerA,
    payerB: dn.accounts.payerB,
    caller: dn.accounts.relayer,
    minDurationSeconds: dn.manifest.lasna.limits.minDurationSeconds,
    advanceTime: (s) => dn.advanceTime(s),
    pump: () => tx.cron(),
    hold: {
      observe: (on) => {
        tx.holdObserve = on;
      },
      deliver: (on) => {
        tx.holdDeliver = on;
      },
    },
    pollMs: 150,
    timeoutMs: 60_000,
    log,
  };
}
