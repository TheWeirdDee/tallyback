import { describe, expect, it } from "vitest";
import {
  canonicalJson,
  formatUsdc,
  lineAmountRaw,
  metadataHash,
  parseRaw,
  parseUsdc,
  isValidInvoiceAmount,
} from "../src";

describe("amounts", () => {
  it("parses exact decimals without floats", () => {
    expect(parseUsdc("10")).toBe(10_000_000n);
    expect(parseUsdc("0.000001")).toBe(1n);
    expect(parseUsdc("1234.5")).toBe(1_234_500_000n);
    expect(parseUsdc("0.1")).toBe(100_000n);
  });
  it("rejects more than six decimals, negatives, exponents and junk", () => {
    for (const bad of ["1.0000001", "-1", "1e6", "", " ", "abc", "1,5", ".5", "5.", "0x10"]) {
      expect(parseUsdc(bad), bad).toBeNull();
    }
  });
  it("formats with at least two decimals and trims the rest", () => {
    expect(formatUsdc(10_000_000n)).toBe("10.00");
    expect(formatUsdc(1n)).toBe("0.000001");
    expect(formatUsdc(1_500_000n)).toBe("1.50");
    expect(formatUsdc(12_345_678n)).toBe("12.345678");
  });
  it("round-trips", () => {
    for (const raw of [1n, 999_999n, 1_000_000n, 123_456_789n, 100_000_000_000n]) {
      expect(parseUsdc(formatUsdc(raw))).toBe(raw);
    }
  });
  it("validates invoice range 1 to 100,000 USDC", () => {
    expect(isValidInvoiceAmount(999_999n)).toBe(false);
    expect(isValidInvoiceAmount(1_000_000n)).toBe(true);
    expect(isValidInvoiceAmount(100_000_000_000n)).toBe(true);
    expect(isValidInvoiceAmount(100_000_000_001n)).toBe(false);
  });
  it("parses raw uint strings strictly", () => {
    expect(parseRaw("0")).toBe(0n);
    expect(parseRaw("007")).toBeNull();
    expect(parseRaw("-1")).toBeNull();
    expect(parseRaw("1.5")).toBeNull();
  });
  it("computes exact line amounts", () => {
    expect(lineAmountRaw("2", 2_500_000n)).toBe(5_000_000n);
    expect(lineAmountRaw("2.5", 2_000_000n)).toBe(5_000_000n);
    expect(lineAmountRaw("0.333333", 1n)).toBeNull(); // not a whole base unit
  });
});

describe("canonical json", () => {
  it("is key-order independent and stable", () => {
    expect(canonicalJson({ b: 1, a: ["x", { d: "1", c: "2" }] })).toBe(
      '{"a":["x",{"c":"2","d":"1"}],"b":1}',
    );
    expect(metadataHash({ a: 1, b: 2 })).toBe(metadataHash({ b: 2, a: 1 }));
  });
  it("rejects floats", () => {
    expect(() => canonicalJson({ a: 1.5 })).toThrow();
  });
});
