import { assertManifestAllowed } from "@tallyback/shared";
import { loadManifest } from "@tallyback/shared/node";
import { loadWorkerEnv } from "./config";
import { createLogger } from "./log";
import { startWorker } from "./worker";

const env = loadWorkerEnv();
const log = createLogger(env.LOG_LEVEL);
const manifest = loadManifest(env.DEPLOYMENT_MANIFEST);
assertManifestAllowed(env.NODE_ENV, manifest);

log.info({ deploymentId: manifest.deploymentId, kind: manifest.kind }, "starting worker");
const worker = await startWorker({
  databaseUrl: env.DATABASE_URL,
  manifest,
  rpc: { base: env.BASE_RPC_URL, unichain: env.UNICHAIN_RPC_URL, lasna: env.LASNA_RPC_URL },
  confirmation: { base: env.BASE_CONFIRMATION_POLICY, unichain: env.UNICHAIN_CONFIRMATION_POLICY },
  pollMs: env.INDEXER_POLL_MS,
  logRange: env.INDEXER_LOG_RANGE,
  encryptionKey: env.DATA_ENCRYPTION_KEY,
  urlPolicy: {
    allowPrivateNetworks: env.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
    allowInsecure: env.WEBHOOK_ALLOW_PRIVATE_NETWORKS,
  },
  webhookTimeoutMs: env.WEBHOOK_TIMEOUT_MS,
  keeperAddress: env.KEEPER_ADDRESS as `0x${string}` | undefined,
  log,
});

const shutdown = async (signal: string) => {
  log.info({ signal }, "shutting down");
  await worker.stop();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
