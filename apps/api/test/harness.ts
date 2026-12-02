import pg from "pg";
import { type Hex } from "viem";
import { type HDAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { createDb, runMigrations, type DbHandle } from "@tallyback/database";
import { Transport, startDevnet, type Devnet } from "@tallyback/devnet";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";
import { startWorker, type RunningWorker } from "@tallyback/worker/worker";
import { createLogger } from "@tallyback/worker/log";
import { buildApp, type BuiltApp } from "../src/app";
import type { ApiEnv } from "../src/config";
import { MemoryRateLimiter } from "../src/lib/rate-limit";

const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://tallyback:tallyback@localhost:5432/tallyback";
export const WEB_ORIGIN = "http://localhost:3000";
export const ENC_KEY = "ab".repeat(32);
export const USDC = 1_000_000n;

export interface Stack {
  dn: Devnet;
  tx: Transport;
  db: DbHandle;
  built: BuiltApp;
  worker: RunningWorker;
  env: ApiEnv;
  limiter: MemoryRateLimiter;
  sync(): Promise<void>;
  stop(): Promise<void>;
}

export async function startStack(over: Partial<ApiEnv> = {}): Promise<Stack> {
  const name = `tb_api_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  const db = createDb(u.toString(), { max: 10 });
  await runMigrations(db.db);

  const dn = await startDevnet();
  const tx = new Transport(dn);
  await tx.start();
  for (const id of [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID]) {
    for (const p of [dn.accounts.payerA, dn.accounts.payerB])
      await dn.fundPayer(id, p.address, 1_000n * USDC);
  }
  const env: ApiEnv = {
    NODE_ENV: "test",
    APP_ENV: "testnet",
    PORT: 0,
    API_ORIGIN: "http://localhost:4000",
    WEB_ORIGIN,
    DATABASE_URL: u.toString(),
    REDIS_URL: undefined,
    SESSION_SECRET: "s".repeat(40),
    DATA_ENCRYPTION_KEY: ENC_KEY,
    DEPLOYMENT_MANIFEST: "unused",
    BASE_RPC_URL: dn.base.rpc,
    UNICHAIN_RPC_URL: dn.unichain.rpc,
    LASNA_RPC_URL: dn.lasna.rpc,
    TRUST_PROXY: 0,
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: true,
    EVIDENCE_DIR: "/nonexistent",
    LOG_LEVEL: "silent",
    ...over,
  };
  const limiter = new MemoryRateLimiter();
  const built = await buildApp({ env, manifest: dn.manifest, db, limiter });
  const worker = await startWorker({
    databaseUrl: u.toString(),
    db,
    manifest: dn.manifest,
    rpc: { base: dn.base.rpc, unichain: dn.unichain.rpc, lasna: dn.lasna.rpc },
    confirmation: { base: "included", unichain: "included" },
    pollMs: 60_000,
    logRange: 500,
    encryptionKey: ENC_KEY,
    urlPolicy: { allowPrivateNetworks: true, allowInsecure: true },
    webhookTimeoutMs: 3000,
    log: createLogger("silent"),
    healthEveryMs: 3_600_000,
  });
  return {
    dn,
    tx,
    db,
    built,
    worker,
    env,
    limiter,
    async sync() {
      await tx.settle();
      await worker.catchUp();
    },
    async stop() {
      await worker.stop();
      await tx.stop();
      await dn.stop();
      await built.close();
      await db.close();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
}

export interface Session {
  cookie: string;
  csrf: string;
  workspaceId: string;
  wallet: string;
}

export interface CallOptions {
  body?: unknown;
  session?: Session;
  bearer?: string;
  headers?: Record<string, string>;
  origin?: string | null;
  csrf?: string | null;
}

export function api(stack: Stack) {
  const app = stack.built.app;
  return async function call(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    o: CallOptions = {},
  ) {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.session) {
      headers.cookie = o.session.cookie;
      if (method !== "GET") {
        if (o.origin !== null) headers.origin = o.origin ?? WEB_ORIGIN;
        if (o.csrf !== null) headers["x-csrf-token"] = o.csrf ?? o.session.csrf;
      }
    }
    if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers,
      payload: o.body as never,
    });
    let json: {
      data?: unknown;
      meta?: Record<string, unknown>;
      error?: { code: string; message: string; fieldErrors?: Record<string, string> };
    } | null = null;
    try {
      json = res.json();
    } catch {
      json = null;
    }
    return { status: res.statusCode, json, raw: res, headers: res.headers };
  };
}

export async function login(
  stack: Stack,
  account: HDAccount,
  opts: { chainId?: number } = {},
): Promise<Session> {
  stack.limiter.reset();
  const call = api(stack);
  const n = await call("POST", "/auth/nonce");
  const nonce = (n.json!.data as { nonce: string }).nonce;
  const message = createSiweMessage({
    address: account.address,
    chainId: opts.chainId ?? 5318007,
    domain: new URL(WEB_ORIGIN).host,
    nonce,
    uri: WEB_ORIGIN,
    version: "1",
    statement: "Sign in to Tallyback. This is free and does not move funds.",
  });
  const signature = await account.signMessage({ message });
  const v = await stack.built.app.inject({
    method: "POST",
    url: "/api/v1/auth/verify",
    payload: { message, signature },
  });
  if (v.statusCode !== 200) throw new Error(`login failed ${v.statusCode} ${v.body}`);
  const cookies = v.cookies;
  const session = cookies.find((c) => c.name === "tb_session")!;
  const csrf = cookies.find((c) => c.name === "tb_csrf")!;
  const body = v.json().data as { workspaces: { id: string }[]; user: { wallet: string } };
  return {
    cookie: `tb_session=${session.value}; tb_csrf=${csrf.value}`,
    csrf: csrf.value,
    workspaceId: body.workspaces[0]!.id,
    wallet: body.user.wallet,
  };
}

export async function signSiwe(
  stack: Stack,
  account: HDAccount,
  over: {
    domain?: string;
    uri?: string;
    nonce?: string;
    issuedAt?: Date;
    expirationTime?: Date;
  } = {},
) {
  stack.limiter.reset();
  const call = api(stack);
  const nonce =
    over.nonce ?? ((await call("POST", "/auth/nonce")).json!.data as { nonce: string }).nonce;
  const message = createSiweMessage({
    address: account.address,
    chainId: 5318007,
    domain: over.domain ?? new URL(WEB_ORIGIN).host,
    nonce,
    uri: over.uri ?? WEB_ORIGIN,
    version: "1",
    issuedAt: over.issuedAt,
    expirationTime: over.expirationTime,
  });
  const signature = await account.signMessage({ message });
  return { message, signature: signature as Hex, nonce };
}

import { inflateSync } from "node:zlib";

/** Extracts the text drawn in a PDF produced by pdf-lib (Flate-compressed content streams). */
export function pdfText(buf: Buffer): string {
  const raw = buf.toString("latin1");
  const out: string[] = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    let body = Buffer.from(m[1]!, "latin1");
    try {
      body = inflateSync(body);
    } catch {
      /* not compressed */
    }
    const text = body.toString("latin1");
    // pdf-lib shows standard-font text as hex strings: <48656c6c6f> Tj
    for (const t of text.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g))
      out.push(Buffer.from(t[1]!, "hex").toString("latin1"));
  }
  return out.join("\n");
}
