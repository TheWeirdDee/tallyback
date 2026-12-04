import { describe, expect, it } from "vitest";
import {
  UnsafeUrlError,
  decryptSecret,
  encryptSecret,
  isBlockedAddress,
  resolveSafeTarget,
  signWebhook,
  validateUrlShape,
  verifyWebhook,
} from "../src/node";

const KEY = "ab".repeat(32);

describe("secret encryption", () => {
  it("round-trips and is non-deterministic", () => {
    const a = encryptSecret("whsec_abc", KEY);
    const b = encryptSecret("whsec_abc", KEY);
    expect(a).not.toBe(b);
    expect(decryptSecret(a, KEY)).toBe("whsec_abc");
  });
  it("rejects tampering and wrong keys", () => {
    const a = encryptSecret("x", KEY);
    const [v, iv, ct, tag] = a.split(".");
    // Flip a real bit of each part (replacing trailing base64 characters can leave the bytes unchanged).
    const flip = (part: string) => {
      const b = Buffer.from(part, "base64url");
      b[0] = b[0]! ^ 1;
      return b.toString("base64url");
    };
    expect(() => decryptSecret([v, iv, ct, flip(tag!)].join("."), KEY)).toThrow();
    expect(() => decryptSecret([v, iv, flip(ct!), tag].join("."), KEY)).toThrow();
    expect(() => decryptSecret([v, flip(iv!), ct, tag].join("."), KEY)).toThrow();
    // A truncated tag is refused rather than checked against fewer bits.
    const short = Buffer.from(tag!, "base64url").subarray(0, 4).toString("base64url");
    expect(() => decryptSecret([v, iv, ct, short].join("."), KEY)).toThrow();
    expect(() => decryptSecret(a, "cd".repeat(32))).toThrow();
  });
});

describe("webhook signatures", () => {
  const body = '{"id":"evt_1"}';
  it("verifies a valid signature and rejects tampering", () => {
    const h = signWebhook("sec", body, 1_000);
    expect(verifyWebhook("sec", body, h, { nowSeconds: 1_100 })).toEqual({ ok: true });
    expect(verifyWebhook("sec", body + " ", h, { nowSeconds: 1_100 })).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(verifyWebhook("other", body, h, { nowSeconds: 1_100 })).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });
  it("enforces the 5 minute tolerance in both directions", () => {
    const h = signWebhook("sec", body, 1_000);
    expect(verifyWebhook("sec", body, h, { nowSeconds: 1_301 })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(verifyWebhook("sec", body, h, { nowSeconds: 699 })).toEqual({
      ok: false,
      reason: "stale",
    });
  });
  it("accepts either secret during a rotation overlap and rejects malformed headers", () => {
    const h = signWebhook("old", body, 5);
    expect(verifyWebhook(["new", "old"], body, h, { nowSeconds: 5 })).toEqual({ ok: true });
    expect(verifyWebhook("old", body, undefined)).toEqual({ ok: false, reason: "malformed" });
    expect(verifyWebhook("old", body, "garbage")).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("SSRF policy", () => {
  const blocked = [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "ff02::1",
  ];
  const allowed = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111"];
  it.each(blocked)("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(allowed)("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it("enforces scheme, port, credentials and literal hosts", () => {
    for (const u of [
      "http://example.com/hook",
      "https://example.com:8443/hook",
      "https://user:pw@example.com/hook",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://[::1]/hook",
      "https://169.254.169.254/latest/meta-data",
      "ftp://example.com/",
      "not a url",
    ]) {
      expect(() => validateUrlShape(u), u).toThrow(UnsafeUrlError);
    }
    expect(validateUrlShape("https://example.com/hook").hostname).toBe("example.com");
    expect(validateUrlShape("https://example.com:443/hook").hostname).toBe("example.com");
  });

  it("rejects a name that resolves to a private address, including mixed answers (DNS rebinding)", async () => {
    const mixed = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    await expect(
      resolveSafeTarget("https://evil.example/hook", { resolver: mixed }),
    ).rejects.toThrow(/disallowed/);
    const priv = async () => [{ address: "127.0.0.1", family: 4 }];
    await expect(
      resolveSafeTarget("https://evil.example/hook", { resolver: priv }),
    ).rejects.toThrow();
    const ok = async () => [{ address: "93.184.216.34", family: 4 }];
    const t = await resolveSafeTarget("https://good.example/hook", { resolver: ok });
    expect(t.address).toBe("93.184.216.34");
  });

  it("dev override permits loopback http only when asked", async () => {
    const t = await resolveSafeTarget("http://127.0.0.1:4010/hook", {
      allowPrivateNetworks: true,
      allowInsecure: true,
    });
    expect(t.address).toBe("127.0.0.1");
  });
});
