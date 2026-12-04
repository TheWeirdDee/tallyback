import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { LASNA_ID } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { loadDotEnv, opt, requireEnv } from "./lib/env";
import { liveChains } from "./lib/live";
import { reconstructInvoice } from "./lib/recovery";

loadDotEnv();
const invoiceId = opt("invoice");
if (!invoiceId || !/^0x[0-9a-f]{64}$/i.test(invoiceId))
  throw new Error(
    "Usage: pnpm invoice:recover --invoice 0x<64 hex characters> [--out .private/recovery.json]",
  );
const env = requireEnv(["BASE_RPC_URL", "UNICHAIN_RPC_URL", "LASNA_RPC_URL"]);
const manifest = loadManifest(
  resolve(process.env.DEPLOYMENT_MANIFEST ?? "deployments/testnet.json"),
);
const chains = liveChains({
  BASE_RPC_URL: env.BASE_RPC_URL!,
  UNICHAIN_RPC_URL: env.UNICHAIN_RPC_URL!,
  LASNA_RPC_URL: env.LASNA_RPC_URL!,
});
const result = await reconstructInvoice(
  manifest,
  {
    [LASNA_ID]: chains.lasna.pub,
    [manifest.base.chainId]: chains.base.pub,
    [manifest.unichain.chainId]: chains.unichain.pub,
  },
  invoiceId as `0x${string}`,
);
const output = resolve(opt("out", `.private/recovery/${invoiceId}.json`)!);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(
  output,
  JSON.stringify(
    result,
    (_, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    2,
  ) + "\n",
  { flag: "wx", mode: 0o600 },
);
console.log(
  `Reconstructed ${result.events.length} canonical events into ${output}. No transaction was sent.`,
);
