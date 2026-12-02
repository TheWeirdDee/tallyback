import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class UnsafeUrlError extends Error {
  constructor(
    message: string,
    readonly category: string,
  ) {
    super(message);
  }
}

export interface ResolvedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function v4Blocked(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".")) {
    const v4 = s.slice(lastColon + 1);
    if (isIP(v4) !== 4) return null;
    const n = ipv4ToInt(v4);
    tail = [(n >>> 16) & 0xffff, n & 0xffff];
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const [head, rest, extra] = s.split("::");
  if (extra !== undefined) return null;
  const toNums = (x: string) => (x === "" ? [] : x.split(":").map((p) => parseInt(p, 16)));
  const h = toNums(head ?? "");
  const r = rest === undefined ? [] : toNums(rest);
  const fill = 8 - h.length - r.length;
  if (rest === undefined ? h.length !== 8 : fill < 0) return null;
  const out = rest === undefined ? h : [...h, ...new Array<number>(fill).fill(0), ...r];
  if (out.length !== 8 || out.some((n) => Number.isNaN(n))) return null;
  if (tail.length) {
    out[6] = tail[0]!;
    out[7] = tail[1]!;
  }
  return out;
}

function v6Blocked(ip: string): boolean {
  const w = expandV6(ip);
  if (!w) return true;
  const allZero = w.every((x) => x === 0);
  if (allZero) return true; // ::
  if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true; // ::1
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible: judge the embedded v4 address.
  if (w.slice(0, 5).every((x) => x === 0) && (w[5] === 0xffff || w[5] === 0)) {
    const v4 = `${w[6]! >> 8}.${w[6]! & 255}.${w[7]! >> 8}.${w[7]! & 255}`;
    return v4Blocked(v4);
  }
  if ((w[0]! & 0xffc0) === 0xfe80) return true; // link-local
  if ((w[0]! & 0xfe00) === 0xfc00) return true; // unique local
  if ((w[0]! & 0xff00) === 0xff00) return true; // multicast
  if (w[0] === 0x2001 && w[1] === 0xdb8) return true; // documentation
  if (w[0] === 0x64 && w[1] === 0xff9b) return true; // NAT64 (embeds v4)
  if (w[0] === 0x2002) return true; // 6to4
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return v4Blocked(ip);
  if (fam === 6) return v6Blocked(ip);
  return true;
}

export interface UrlPolicy {
  /** Development and tests only. */
  allowPrivateNetworks?: boolean;
  /** Development and tests only: permit plain http and non-443 ports. */
  allowInsecure?: boolean;
  resolver?: (host: string) => Promise<{ address: string; family: number }[]>;
}

/** Static checks that need no DNS: scheme, credentials, port and literal hosts. */
export function validateUrlShape(raw: string, policy: UrlPolicy = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError("not a valid URL", "invalid_url");
  }
  if (raw.length > 2048) throw new UnsafeUrlError("URL too long", "invalid_url");
  if (!policy.allowInsecure && url.protocol !== "https:") {
    throw new UnsafeUrlError("only https is allowed", "scheme");
  }
  if (policy.allowInsecure && url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UnsafeUrlError("only http(s) is allowed", "scheme");
  }
  if (url.username || url.password)
    throw new UnsafeUrlError("credentials are not allowed", "credentials");
  if (!policy.allowInsecure && url.port && url.port !== "443") {
    throw new UnsafeUrlError("only port 443 is allowed", "port");
  }
  if (url.hash) throw new UnsafeUrlError("fragments are not allowed", "fragment");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || host.toLowerCase() === "localhost" || host.endsWith(".localhost")) {
    if (!policy.allowPrivateNetworks) throw new UnsafeUrlError("host not allowed", "host");
  }
  if (isIP(host) && !policy.allowPrivateNetworks && isBlockedAddress(host)) {
    throw new UnsafeUrlError("address not allowed", "address");
  }
  return url;
}

/**
 * Resolves the host and returns one pinned address. Every resolved address must be public: a name that
 * resolves to both public and private addresses is rejected, which defeats simple DNS rebinding. The
 * caller must connect to the returned address (not re-resolve) and must not follow redirects.
 */
export async function resolveSafeTarget(
  raw: string,
  policy: UrlPolicy = {},
): Promise<ResolvedTarget> {
  const url = validateUrlShape(raw, policy);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const resolver = policy.resolver ?? ((h: string) => lookup(h, { all: true }));
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host);
  if (addrs.length === 0) throw new UnsafeUrlError("host did not resolve", "dns");
  if (!policy.allowPrivateNetworks) {
    for (const a of addrs) {
      if (isBlockedAddress(a.address)) {
        throw new UnsafeUrlError("host resolves to a disallowed address", "address");
      }
    }
  }
  const first = addrs[0]!;
  return { url, address: first.address, family: first.family === 6 ? 6 : 4 };
}
