import { createHmac } from "node:crypto";
import { badRequest } from "./errors";

/** Opaque, signed pagination cursor over a stable (timestamp, id) ordering. */
export interface CursorValue {
  t: string;
  id: string;
}

export function encodeCursor(secret: string, v: CursorValue): string {
  const body = Buffer.from(JSON.stringify(v)).toString("base64url");
  const mac = createHmac("sha256", secret).update(body).digest("base64url").slice(0, 22);
  return `${body}.${mac}`;
}

export function decodeCursor(secret: string, c: string | undefined): CursorValue | null {
  if (!c) return null;
  const [body, mac] = c.split(".");
  if (!body || !mac) throw badRequest("The pagination cursor is invalid");
  const expected = createHmac("sha256", secret).update(body).digest("base64url").slice(0, 22);
  if (expected !== mac) throw badRequest("The pagination cursor is invalid");
  try {
    const v = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as CursorValue;
    if (typeof v.t !== "string" || typeof v.id !== "string" || Number.isNaN(Date.parse(v.t)))
      throw new Error();
    return v;
  } catch {
    throw badRequest("The pagination cursor is invalid");
  }
}
