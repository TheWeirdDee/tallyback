import { z } from "zod";
import { LASNA, PAYMENT_CHAINS } from "@tallyback/shared";

const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

export const apiEnv = z.object({
  NODE_ENV: z.string().default("development"),
  APP_ENV: z.literal("testnet").default("testnet"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  API_ORIGIN: z.string().url().default("http://localhost:4000"),
  WEB_ORIGIN: z.string().url().default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().optional(),
  SESSION_SECRET: z.string().min(32, "must be at least 32 characters"),
  DATA_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "must be 32 bytes as 64 hex characters"),
  DEPLOYMENT_MANIFEST: z.string().default("deployments/testnet.json"),
  BASE_RPC_URL: z.string().url().default(PAYMENT_CHAINS[0].publicRpc),
  UNICHAIN_RPC_URL: z.string().url().default(PAYMENT_CHAINS[1].publicRpc),
  LASNA_RPC_URL: z.string().url().default(LASNA.publicRpc),
  /** Number of trusted reverse proxies in front of the API (for client IPs). */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  /** Development and test only. Refused when NODE_ENV=production. */
  WEBHOOK_ALLOW_PRIVATE_NETWORKS: bool,
  EVIDENCE_DIR: z.string().default("evidence/runs"),
  LOG_LEVEL: z.string().default("info"),
});

export type ApiEnv = z.infer<typeof apiEnv>;

export function loadApiEnv(source: NodeJS.ProcessEnv = process.env): ApiEnv {
  const parsed = apiEnv.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid API environment (values not shown): ${issues.join("; ")}`);
  }
  const env = parsed.data;
  if (env.NODE_ENV === "production") {
    if (env.WEBHOOK_ALLOW_PRIVATE_NETWORKS)
      throw new Error("WEBHOOK_ALLOW_PRIVATE_NETWORKS is refused in production");
    if (!env.API_ORIGIN.startsWith("https://") || !env.WEB_ORIGIN.startsWith("https://")) {
      throw new Error("API_ORIGIN and WEB_ORIGIN must be https in production");
    }
  }
  return env;
}
