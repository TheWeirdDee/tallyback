import type { PublicClient } from "viem";
import type { DbHandle } from "@tallyback/database";
import type { DeploymentManifest } from "@tallyback/shared";
import type { ApiEnv } from "./config";
import type { AuthService } from "./auth/auth";
import type { RateLimiter } from "./lib/rate-limit";

export interface AppContext {
  env: ApiEnv;
  db: DbHandle;
  manifest: DeploymentManifest;
  limiter: RateLimiter;
  auth: AuthService;
  clients: { base: PublicClient; unichain: PublicClient; lasna: PublicClient };
  now(): Date;
}
