/**
 * Local isolated stack: three Anvil chains with test doubles, the real contracts, a fresh Postgres
 * database, the API and the worker. Used by `pnpm dev` and by the browser end-to-end tests.
 *
 * This is a development harness. It is not Reactive and not a public network, and nothing it produces is
 * ever presented as live-network evidence.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { createDb, runMigrations } from "@tallyback/database";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";
import { Transport, startDevnet } from "@tallyback/devnet";
import { startWorker } from "@tallyback/worker/worker";
import { createLogger } from "@tallyback/worker/log";
import { buildApp } from "../apps/api/src/app";
import type { ApiEnv } from "../apps/api/src/config";
import { MemoryRateLimiter } from "../apps/api/src/lib/rate-limit";

const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const ports = {
  base: num("DEV_BASE_PORT", 8545),
  unichain: num("DEV_UNICHAIN_PORT", 8546),
  lasna: num("DEV_LASNA_PORT", 8547),
};
const apiPort = num("API_PORT", 4000);
const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:3000";
const adminUrl =
  process.env.DEV_DATABASE_ADMIN_URL ?? "postgres://tallyback:tallyback@localhost:5432/postgres";
const dbName = process.env.DEV_DATABASE_NAME ?? "tallyback_dev";
const minDuration = num("DEV_MIN_DURATION_SECONDS", 60);
const outDir = resolve(process.env.DEV_STATE_DIR ?? ".dev");
const ENC_KEY = "ab".repeat(32);

const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
await admin.query(`drop database if exists ${dbName} with (force)`);
await admin.query(`create database ${dbName}`);
await admin.end();
const dbUrl = new URL(adminUrl);
dbUrl.pathname = `/${dbName}`;
const db = createDb(dbUrl.toString(), { max: 10 });
await runMigrations(db.db);

const dn = await startDevnet({
  ports,
  minDurationSeconds: minDuration,
  maxRegistrationsPerDay: num("DEV_MAX_REGISTRATIONS_PER_DAY", 250),
  maxActiveInvoices: num("DEV_MAX_ACTIVE_INVOICES", 250),
});
// A slower observer makes genuine two-chain races reproducible from a browser: both deposits land first.
const tx = new Transport(dn, { pollMs: num("DEV_TRANSPORT_POLL_MS", 120) });
await tx.start();
const USDC = 1_000_000n;
for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID]) {
  for (const p of [dn.accounts.payerA, dn.accounts.payerB, dn.accounts.payerC])
    await dn.fundPayer(id, p.address, 1_000n * USDC);
}

mkdirSync(outDir, { recursive: true });
const manifestPath = resolve(outDir, "manifest.json");
writeFileSync(manifestPath, JSON.stringify(dn.manifest, null, 2));

const env: ApiEnv = {
  NODE_ENV: "development",
  APP_ENV: "testnet",
  PORT: apiPort,
  API_ORIGIN: `http://localhost:${apiPort}`,
  WEB_ORIGIN: webOrigin,
  DATABASE_URL: dbUrl.toString(),
  REDIS_URL: undefined,
  SESSION_SECRET: "dev-session-secret-".padEnd(40, "x"),
  DATA_ENCRYPTION_KEY: ENC_KEY,
  DEPLOYMENT_MANIFEST: manifestPath,
  BASE_RPC_URL: dn.base.rpc,
  UNICHAIN_RPC_URL: dn.unichain.rpc,
  LASNA_RPC_URL: dn.lasna.rpc,
  TRUST_PROXY: 0,
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: true,
  EVIDENCE_DIR: resolve(process.env.DEV_EVIDENCE_DIR ?? ".dev/evidence"),
  LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
};
const built = await buildApp({ env, manifest: dn.manifest, db, limiter: new MemoryRateLimiter() });
await built.app.listen({ port: apiPort, host: "127.0.0.1" });

const worker = await startWorker({
  databaseUrl: dbUrl.toString(),
  db,
  manifest: dn.manifest,
  rpc: { base: dn.base.rpc, unichain: dn.unichain.rpc, lasna: dn.lasna.rpc },
  confirmation: { base: "included", unichain: "included" },
  pollMs: 1000,
  logRange: 500,
  encryptionKey: ENC_KEY,
  urlPolicy: { allowPrivateNetworks: true, allowInsecure: true },
  webhookTimeoutMs: 3000,
  log: createLogger(process.env.LOG_LEVEL ?? "warn"),
  healthEveryMs: 5000,
});

writeFileSync(
  resolve(outDir, "state.json"),
  JSON.stringify(
    {
      api: env.API_ORIGIN,
      rpc: { base: dn.base.rpc, unichain: dn.unichain.rpc, lasna: dn.lasna.rpc },
      manifest: manifestPath,
      deploymentId: dn.manifest.deploymentId,
    },
    null,
    2,
  ),
);
console.log(
  `READY api=${env.API_ORIGIN} base=${dn.base.rpc} unichain=${dn.unichain.rpc} lasna=${dn.lasna.rpc} (isolated dev harness, not live networks)`,
);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await worker.stop().catch(() => undefined);
  await tx.stop().catch(() => undefined);
  await built.close().catch(() => undefined);
  await db.close().catch(() => undefined);
  await dn.stop().catch(() => undefined);
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
setInterval(() => undefined, 1 << 30);
