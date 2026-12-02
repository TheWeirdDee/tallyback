import { randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { and, eq, gt, isNull } from "drizzle-orm";
import { recoverMessageAddress, type Hex } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { apiKeys, authNonces, sessions, users, workspaces, type Db } from "@tallyback/database";
import { LASNA_ID, PAYMENT_CHAINS } from "@tallyback/shared";
import { randomToken, safeEqual, sha256Hex } from "@tallyback/shared/node";
import { badRequest, forbidden, notFound, unauthorized } from "../lib/errors";
import type { AuthMode } from "../lib/route";
import { LIMITS, type RateLimiter } from "../lib/rate-limit";
import type { ApiEnv } from "../config";

export const SESSION_COOKIE = "tb_session";
const NONCE_TTL_MS = 5 * 60 * 1000;
const IDLE_MS = 24 * 3600 * 1000;
const ABSOLUTE_MS = 7 * 24 * 3600 * 1000;
const ALLOWED_SIWE_CHAINS: number[] = [LASNA_ID, ...PAYMENT_CHAINS.map((c) => c.id)];

export type AuthContext =
  | { kind: "session"; userId: string; wallet: string; sessionHash: string; csrfHash: string }
  | { kind: "apikey"; keyId: string; workspaceId: string; scopes: string[] };

export const API_KEY_SCOPES = [
  "invoices:read",
  "invoices:write",
  "payments:read",
  "analytics:read",
] as const;

export class AuthService {
  constructor(
    private readonly db: Db,
    private readonly env: ApiEnv,
    private readonly limiter: RateLimiter,
    private readonly now: () => Date,
  ) {}

  get domain(): string {
    return new URL(this.env.WEB_ORIGIN).host;
  }

  /* ----------------------------------------------------------------------------------- SIWE */

  async issueNonce(): Promise<{ nonce: string; expiresAt: Date; domain: string }> {
    // EIP-4361 nonces must be alphanumeric: 128 random bits as hex.
    const nonce = randomBytes(16).toString("hex");
    const expiresAt = new Date(this.now().getTime() + NONCE_TTL_MS);
    await this.db.insert(authNonces).values({
      hash: sha256Hex(nonce),
      domain: this.domain,
      issuedAt: this.now(),
      expiresAt,
    });
    return { nonce, expiresAt, domain: this.domain };
  }

  /**
   * Verifies an EIP-4361 message and signature (externally owned accounts only), consumes the nonce
   * atomically and creates a rotated session. Smart-contract wallets (ERC-1271) are not supported.
   */
  async verifyAndCreateSession(
    message: string,
    signature: Hex,
    previousToken: string | undefined,
  ): Promise<{
    token: string;
    csrfToken: string;
    wallet: string;
    userId: string;
    expiresAt: Date;
    created: boolean;
  }> {
    let parsed;
    try {
      parsed = parseSiweMessage(message);
    } catch {
      throw badRequest("The sign-in message is malformed");
    }
    if (!parsed.address || !parsed.nonce || !parsed.chainId || !parsed.uri) {
      throw badRequest("The sign-in message is incomplete");
    }
    if (!ALLOWED_SIWE_CHAINS.includes(parsed.chainId))
      throw badRequest("Unsupported network for sign-in");
    const now = this.now();
    const valid = validateSiweMessage({
      message: parsed,
      domain: this.domain,
      time: now,
    });
    if (!valid) throw unauthorized("The sign-in message is not valid for this site or has expired");
    if (new URL(parsed.uri).origin !== new URL(this.env.WEB_ORIGIN).origin) {
      throw unauthorized("The sign-in message URI does not match this site");
    }
    if (!parsed.issuedAt || now.getTime() - parsed.issuedAt.getTime() > NONCE_TTL_MS + 60_000) {
      throw unauthorized("The sign-in message is too old");
    }

    let recovered: string;
    try {
      recovered = await recoverMessageAddress({ message, signature });
    } catch {
      throw unauthorized("The signature is not valid");
    }
    if (recovered.toLowerCase() !== parsed.address.toLowerCase())
      throw unauthorized("The signature does not match the account");

    // Atomic one-time consumption: only the first caller can flip consumed_at.
    const consumed = await this.db
      .update(authNonces)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authNonces.hash, sha256Hex(parsed.nonce)),
          eq(authNonces.domain, this.domain),
          isNull(authNonces.consumedAt),
          gt(authNonces.expiresAt, now),
        ),
      )
      .returning({ hash: authNonces.hash });
    if (consumed.length === 0)
      throw unauthorized("The sign-in request expired or was already used");

    const wallet = parsed.address.toLowerCase();
    let created = false;
    let user = (await this.db.select().from(users).where(eq(users.wallet, wallet)).limit(1))[0];
    if (!user) {
      const ins = await this.db
        .insert(users)
        .values({ wallet, siweChainId: BigInt(parsed.chainId) })
        .onConflictDoNothing()
        .returning();
      user =
        ins[0] ?? (await this.db.select().from(users).where(eq(users.wallet, wallet)).limit(1))[0]!;
      created = ins.length > 0;
    } else {
      await this.db
        .update(users)
        .set({ lastSeenAt: now, siweChainId: BigInt(parsed.chainId) })
        .where(eq(users.id, user.id));
    }

    // Session rotation: a previous session cookie never survives a new sign-in.
    if (previousToken) {
      await this.db
        .update(sessions)
        .set({ revokedAt: now })
        .where(eq(sessions.tokenHash, sha256Hex(previousToken)));
    }
    const token = randomToken(256);
    const csrfToken = randomToken(128);
    const expiresAt = new Date(now.getTime() + IDLE_MS);
    await this.db.insert(sessions).values({
      tokenHash: sha256Hex(token),
      userId: user.id,
      nonceHash: sha256Hex(parsed.nonce),
      csrfHash: sha256Hex(csrfToken),
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      absoluteExpiresAt: new Date(now.getTime() + ABSOLUTE_MS),
    });
    return { token, csrfToken, wallet, userId: user.id, expiresAt, created };
  }

  async revoke(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.db
      .update(sessions)
      .set({ revokedAt: this.now() })
      .where(eq(sessions.tokenHash, sha256Hex(token)));
  }

  /* ------------------------------------------------------------------------------ resolution */

  private async sessionFrom(
    token: string,
  ): Promise<Extract<AuthContext, { kind: "session" }> | null> {
    const h = sha256Hex(token);
    const rows = await this.db
      .select({ s: sessions, u: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.tokenHash, h))
      .limit(1);
    const r = rows[0];
    const now = this.now();
    if (!r || r.s.revokedAt || r.s.expiresAt <= now || r.s.absoluteExpiresAt <= now) return null;
    // Sliding idle expiry, capped by the absolute lifetime; written at most once a minute.
    if (now.getTime() - r.s.lastSeenAt.getTime() > 60_000) {
      const next = new Date(Math.min(now.getTime() + IDLE_MS, r.s.absoluteExpiresAt.getTime()));
      await this.db
        .update(sessions)
        .set({ lastSeenAt: now, expiresAt: next })
        .where(eq(sessions.tokenHash, h));
    }
    return {
      kind: "session",
      userId: r.u.id,
      wallet: r.u.wallet,
      sessionHash: h,
      csrfHash: r.s.csrfHash,
    };
  }

  private async apiKeyFrom(bearer: string): Promise<AuthContext | null> {
    const m = /^tbk_([A-Za-z0-9_-]{8})_([A-Za-z0-9_-]{32,})$/.exec(bearer);
    if (!m) return null;
    const prefix = `tbk_${m[1]}`;
    const row = (
      await this.db.select().from(apiKeys).where(eq(apiKeys.keyPrefix, prefix)).limit(1)
    )[0];
    if (!row || row.revokedAt) return null;
    if (row.expiresAt && row.expiresAt <= this.now()) return null;
    if (!safeEqual(sha256Hex(m[2]!), row.secretHash)) return null;
    if (!row.lastUsedAt || this.now().getTime() - row.lastUsedAt.getTime() > 60_000) {
      await this.db.update(apiKeys).set({ lastUsedAt: this.now() }).where(eq(apiKeys.id, row.id));
    }
    await this.limiter.hit(`key:${row.id}`, LIMITS.privateKey.limit, LIMITS.privateKey.window);
    return { kind: "apikey", keyId: row.id, workspaceId: row.workspaceId, scopes: row.scopes };
  }

  async resolve(
    req: FastifyRequest,
    mode: AuthMode,
    params: Record<string, string>,
    method: string,
  ): Promise<{ auth: AuthContext | null; workspaceId: string | null }> {
    if (mode === "public") return { auth: null, workspaceId: null };

    const header = req.headers.authorization;
    const bearer = header?.startsWith("Bearer ") ? header.slice(7).trim() : null;
    const cookie = (req as FastifyRequest & { cookies?: Record<string, string | undefined> })
      .cookies?.[SESSION_COOKIE];
    const mutating = method !== "GET";

    let auth: AuthContext | null = null;
    if (bearer) {
      // API keys never fall back to cookies, and cookies never satisfy a Bearer request.
      auth = await this.apiKeyFrom(bearer);
      if (!auth) throw unauthorized("The API key is invalid, expired or revoked");
    } else if (cookie) {
      const sess = await this.sessionFrom(cookie);
      if (!sess) throw unauthorized("Your session expired. Sign in again.");
      if (mutating) this.checkCsrf(req, sess);
      auth = sess;
    }
    if (!auth) throw unauthorized();

    if (mode === "session") {
      if (auth.kind !== "session") throw forbidden("A wallet session is required");
      return { auth, workspaceId: null };
    }
    if (mode === "owner") {
      if (auth.kind !== "session")
        throw forbidden("Only the workspace owner's wallet session can do this");
      const wid = params.wid;
      if (!wid) throw notFound();
      await this.assertOwner(auth.userId, wid);
      await this.limiter.hit(
        `ws:${wid}:mut`,
        LIMITS.workspaceMutation.limit,
        LIMITS.workspaceMutation.window,
      );
      return { auth, workspaceId: wid };
    }

    const wid = params.wid;
    if (!wid) throw notFound();
    if (auth.kind === "session") {
      await this.assertOwner(auth.userId, wid);
    } else {
      // A key reaches only its own workspace; anything else looks like a missing resource.
      if (auth.workspaceId !== wid) throw notFound();
      const need = mode.scope ?? (mode.workspace === "write" ? "invoices:write" : "invoices:read");
      const ok =
        auth.scopes.includes(need) ||
        (mode.workspace === "read" &&
          need === "invoices:read" &&
          auth.scopes.includes("invoices:write"));
      if (!ok) throw forbidden(`This API key lacks the ${need} scope`);
    }
    if (mutating)
      await this.limiter.hit(
        `ws:${wid}:mut`,
        LIMITS.workspaceMutation.limit,
        LIMITS.workspaceMutation.window,
      );
    return { auth, workspaceId: wid };
  }

  private async assertOwner(userId: string, workspaceId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) throw notFound();
    const w = await this.db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), eq(workspaces.ownerId, userId)))
      .limit(1);
    if (w.length === 0) throw notFound();
  }

  private checkCsrf(req: FastifyRequest, auth: Extract<AuthContext, { kind: "session" }>): void {
    const origin = req.headers.origin;
    if (!origin || origin !== new URL(this.env.WEB_ORIGIN).origin)
      throw forbidden("Request origin is not allowed");
    const token = req.headers["x-csrf-token"];
    if (typeof token !== "string" || !safeEqual(sha256Hex(token), auth.csrfHash))
      throw forbidden("Missing or invalid CSRF token");
  }
}
