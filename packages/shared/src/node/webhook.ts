import { createHmac } from "node:crypto";
import { safeEqual } from "./crypto";

export const SIGNATURE_HEADER = "Tallyback-Signature";
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** `t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>` */
export function signWebhook(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`).digest("hex");
  return `t=${timestampSeconds},v1=${mac}`;
}

export interface VerifyOptions {
  nowSeconds?: number;
  toleranceSeconds?: number;
}

export type VerifyResult = { ok: true } | { ok: false; reason: "malformed" | "stale" | "mismatch" };

/**
 * Verifies a delivery. Pass every currently valid secret (the current one and, shortly after a
 * rotation, the previous one). Constant-time comparison; rejects timestamps outside the tolerance.
 */
export function verifyWebhook(
  secrets: string | string[],
  rawBody: string,
  header: string | undefined,
  opts: VerifyOptions = {},
): VerifyResult {
  if (!header) return { ok: false, reason: "malformed" };
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return i < 0 ? [p, ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isInteger(t) || !v1) return { ok: false, reason: "malformed" };
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > (opts.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS)) {
    return { ok: false, reason: "stale" };
  }
  for (const s of Array.isArray(secrets) ? secrets : [secrets]) {
    const expected = createHmac("sha256", s).update(`${t}.${rawBody}`).digest("hex");
    if (safeEqual(expected, v1)) return { ok: true };
  }
  return { ok: false, reason: "mismatch" };
}
