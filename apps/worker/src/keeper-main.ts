import { createWalletClient, defineChain, http, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { LASNA, LASNA_ID } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { createKeeper } from "./keeper";
import { createLogger } from "./log";
import { makeClient } from "./rpc";

/**
 * Keeper process (Railway service with SERVICE=keeper). Separate from the worker on purpose: the worker
 * and API hold no signing key. This process holds one unprivileged key that only pays gas for the public
 * `processDue` call, and only when the coordinator has due work.
 */
const env = z
  .object({
    KEEPER_PRIVATE_KEY: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte key"),
    LASNA_RPC_URL: z.string().url().default(LASNA.publicRpc),
    DEPLOYMENT_MANIFEST: z.string().default("deployments/testnet.json"),
    KEEPER_POLL_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(60_000),
    KEEPER_MAX_TX_PER_HOUR: z.coerce.number().int().min(1).max(120).default(12),
    KEEPER_MIN_BALANCE_WEI: z.coerce.bigint().default(100_000_000_000_000_000n),
    LOG_LEVEL: z.string().default("info"),
  })
  .safeParse(process.env);
if (!env.success) {
  // Never print values: one of them is a private key.
  console.error(
    `Invalid keeper environment (values not shown): ${env.error.issues.map((i) => i.path.join(".")).join(", ")}`,
  );
  process.exit(1);
}
const cfg = env.data;
const log = createLogger(cfg.LOG_LEVEL).child({ service: "keeper" });
const manifest = loadManifest(cfg.DEPLOYMENT_MANIFEST);
const account = privateKeyToAccount(cfg.KEEPER_PRIVATE_KEY as `0x${string}`);
const pub = makeClient(LASNA_ID, cfg.LASNA_RPC_URL);
const wallet = createWalletClient({
  account,
  chain: defineChain({
    id: LASNA_ID,
    name: LASNA.name,
    nativeCurrency: { name: LASNA.nativeSymbol, symbol: LASNA.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [cfg.LASNA_RPC_URL] } },
  }),
  transport: http(cfg.LASNA_RPC_URL, { retryCount: 4, retryDelay: 600, timeout: 30_000 }),
});
const keeper = createKeeper({
  pub,
  wallet,
  account,
  coordinator: manifest.lasna.coordinator.address as Address,
  maxTxPerHour: cfg.KEEPER_MAX_TX_PER_HOUR,
  minBalanceWei: cfg.KEEPER_MIN_BALANCE_WEI,
  log,
});
log.info(
  {
    keeper: account.address,
    coordinator: manifest.lasna.coordinator.address,
    pollMs: cfg.KEEPER_POLL_MS,
  },
  "keeper started",
);

let stopped = false;
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => (stopped = true));
while (!stopped) {
  let r = await keeper.tick();
  // Drain a backlog in consecutive calls, within the hourly cap.
  while (r === "sent" && !stopped) r = await keeper.tick();
  if (r !== "idle" && r !== "cron") log.info({ result: r, ...keeper.status }, "keeper tick");
  const until = Date.now() + cfg.KEEPER_POLL_MS;
  while (!stopped && Date.now() < until) await new Promise((res) => setTimeout(res, 1000));
}
log.info("keeper stopped");
process.exit(0);
