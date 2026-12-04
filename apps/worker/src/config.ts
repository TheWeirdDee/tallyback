import { z } from "zod";
import { LASNA, PAYMENT_CHAINS } from "@tallyback/shared";

/**
 * Confirmation policy for settlement webhooks and "confirmed" amounts. `included` trusts the node's
 * latest block, `safe` and `finalized` use those RPC tags where the chain supports them, and a number
 * means that many blocks on top of the event.
 */
const policy = z
  .string()
  .default("included")
  .refine((v) => v === "included" || v === "safe" || v === "finalized" || /^\d{1,4}$/.test(v), {
    message: "must be included, safe, finalized or a block count",
  });

const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

export const workerEnv = z.object({
  NODE_ENV: z.string().default("development"),
  APP_ENV: z.literal("testnet").default("testnet"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().optional(),
  DEPLOYMENT_MANIFEST: z.string().default("deployments/testnet.json"),
  BASE_RPC_URL: z.string().url().default(PAYMENT_CHAINS[0].publicRpc),
  UNICHAIN_RPC_URL: z.string().url().default(PAYMENT_CHAINS[1].publicRpc),
  LASNA_RPC_URL: z.string().url().default(LASNA.publicRpc),
  BASE_CONFIRMATION_POLICY: policy,
  UNICHAIN_CONFIRMATION_POLICY: policy,
  INDEXER_POLL_MS: z.coerce.number().int().min(250).max(60_000).default(3000),
  INDEXER_LOG_RANGE: z.coerce.number().int().min(1).max(50_000).default(2000),
  DATA_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "must be 32 bytes as 64 hex characters"),
  LOG_LEVEL: z.string().default("info"),
  /** Public address of the keeper wallet (see keeper-main.ts). Health shows its balance; no key here. */
  KEEPER_ADDRESS: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .optional(),
  /** Development and test only. Refused when NODE_ENV=production. */
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: bool,
  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30_000).default(10_000),
});

export type WorkerEnv = z.infer<typeof workerEnv>;

export function loadWorkerEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const parsed = workerEnv.safeParse(source);
  if (!parsed.success) {
    const missing = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid worker environment (values not shown): ${missing.join("; ")}`);
  }
  const env = parsed.data;
  if (env.NODE_ENV === "production" && env.WEBHOOK_ALLOW_PRIVATE_NETWORKS) {
    throw new Error("WEBHOOK_ALLOW_PRIVATE_NETWORKS is refused in production");
  }
  return env;
}
