import { type Hex, keccak256, toBytes } from "viem";

/**
 * Deterministic JSON serialisation (sorted keys, no whitespace, strings only for numbers).
 * Equivalent to RFC 8785 for the string/array/object subset used by invoice metadata.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new Error("Floats are not allowed in canonical JSON");
    return String(value);
  }
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  throw new Error(`Unsupported value in canonical JSON: ${typeof value}`);
}

/** keccak256 of canonical UTF-8 JSON. Commit only public, non-PII terms metadata. */
export function metadataHash(value: unknown): Hex {
  return keccak256(toBytes(canonicalJson(value)));
}
