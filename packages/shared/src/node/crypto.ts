import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const b64 = (b: Buffer) => b.toString("base64url");

function keyOf(keyHex: string): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) throw new Error("encryption key must be 32 bytes of hex");
  return Buffer.from(keyHex, "hex");
}

/** AES-256-GCM. Output format: v1.<iv>.<ciphertext>.<tag>, all base64url. */
export function encryptSecret(plain: string, keyHex: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(keyHex), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1.${b64(iv)}.${b64(ct)}.${b64(c.getAuthTag())}`;
}

export function decryptSecret(token: string, keyHex: string): string {
  const [v, iv, ct, tag] = token.split(".");
  if (v !== "v1" || !iv || !ct || !tag) throw new Error("unsupported ciphertext format");
  const authTag = Buffer.from(tag, "base64url");
  // Pin the full 16-byte tag: without authTagLength Node accepts truncated GCM tags, which weakens forgery.
  if (authTag.length !== 16) throw new Error("invalid authentication tag");
  const d = createDecipheriv("aes-256-gcm", keyOf(keyHex), Buffer.from(iv, "base64url"), {
    authTagLength: 16,
  });
  d.setAuthTag(authTag);
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/** URL-safe random token with the requested number of random bits (rounded up to whole bytes). */
export function randomToken(bits: number): string {
  return randomBytes(Math.ceil(bits / 8)).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
