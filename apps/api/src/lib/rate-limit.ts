import { Redis } from "ioredis";
import { tooMany } from "./errors";

export interface RateLimiter {
  /** Counts one hit for `key`. Throws a 429 ApiError when the window budget is exhausted. */
  hit(key: string, limit: number, windowSeconds: number): Promise<void>;
  close(): Promise<void>;
}

/** Fixed-window counters in Redis, shared by every API instance. */
export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}
  async hit(key: string, limit: number, windowSeconds: number): Promise<void> {
    const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
    const k = `rl:${key}:${bucket}`;
    const n = await this.redis.incr(k);
    if (n === 1) await this.redis.expire(k, windowSeconds + 1);
    if (n > limit) {
      const retry = windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds);
      throw tooMany(Math.max(1, retry));
    }
  }
  async close(): Promise<void> {
    this.redis.disconnect();
  }
}

/** Process-local fallback for development and tests when no Redis is configured. */
export class MemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, { n: number; resetAt: number }>();
  async hit(key: string, limit: number, windowSeconds: number): Promise<void> {
    const now = Date.now();
    const b = this.buckets.get(key);
    if (!b || b.resetAt <= now) {
      this.buckets.set(key, { n: 1, resetAt: now + windowSeconds * 1000 });
      return;
    }
    b.n++;
    if (b.n > limit) throw tooMany(Math.max(1, Math.ceil((b.resetAt - now) / 1000)));
  }
  /** Clears all counters. Used by tests that sign in repeatedly from one address. */
  reset(): void {
    this.buckets.clear();
  }
  async close(): Promise<void> {
    this.buckets.clear();
  }
}

export function createRateLimiter(redisUrl: string | undefined): RateLimiter {
  if (!redisUrl) return new MemoryRateLimiter();
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });
  redis.on("error", () => undefined);
  return new RedisRateLimiter(redis);
}

/** Documented limits per PRD 6.5. */
export const LIMITS = {
  publicRead: { limit: 120, window: 60 },
  publicPrepare: { limit: 20, window: 60 },
  /** Read-only receipt reconciliation from a pending checkout; separate so polling never starves prepare. */
  publicReconcile: { limit: 60, window: 60 },
  authNonce: { limit: 10, window: 60 },
  privateKey: { limit: 120, window: 60 },
  workspaceMutation: { limit: 30, window: 60 },
  redeliver: { limit: 10, window: 60 },
} as const;
