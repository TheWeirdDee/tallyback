/**
 * pnpm keeper [--once]
 *
 * Runs the coordinator keeper locally from a keystore (the hosted keeper runs on Railway as SERVICE=keeper
 * with KEEPER_PRIVATE_KEY). It calls the public `processDue` only when the node's gas estimate shows due
 * work: expiring an invoice, starting a close or re-dispatching a retry. --once drains what is due now and
 * exits; without it the keeper polls every minute.
 *
 * Variables: LASNA_RPC_URL, KEEPER_KEYSTORE_PATH (default .secrets/keystores/keeper), KEYSTORE_PASSWORD_FILE,
 * optional DEPLOYMENT_MANIFEST (default deployments/testnet.json).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { formatEther, type Address } from "viem";
import { LASNA, LASNA_ID } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { createKeeper } from "../apps/worker/src/keeper";
import { flag, loadDotEnv } from "./lib/env";
import { readKeystore } from "./lib/keystore";
import { liveChain } from "./lib/live";

loadDotEnv();
const manifest = loadManifest(
  resolve(process.env.DEPLOYMENT_MANIFEST || "deployments/testnet.json"),
);
const lasna = liveChain(LASNA_ID, process.env.LASNA_RPC_URL || LASNA.publicRpc);
const account = readKeystore(
  resolve(process.env.KEEPER_KEYSTORE_PATH || ".secrets/keystores/keeper"),
  readFileSync(process.env.KEYSTORE_PASSWORD_FILE || ".secrets/keystore.pass", "utf8").trim(),
);
const log = {
  info: (o: object, m: string) => console.log(m, JSON.stringify(o)),
  warn: (o: object, m: string) => console.warn(m, JSON.stringify(o)),
};
const keeper = createKeeper({
  pub: lasna.pub,
  wallet: lasna.wallet(account),
  account,
  coordinator: manifest.lasna.coordinator.address as Address,
  maxTxPerHour: 60,
  minBalanceWei: 10n ** 16n,
  log,
});
const balance = await lasna.pub.getBalance({ address: account.address });
console.log(`keeper ${account.address} holds ${formatEther(balance)} lREACT`);

const once = flag("once");
for (;;) {
  let r = await keeper.tick();
  let sent = 0;
  while (r === "sent") {
    sent++;
    r = await keeper.tick();
  }
  console.log(`${new Date().toISOString()}  ${sent} call(s) sent, now ${r}`);
  if (once) process.exit(r === "idle" || r === "cron" ? 0 : 1);
  await new Promise((res) => setTimeout(res, 60_000));
}
