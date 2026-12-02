import { describe, expect, it } from "vitest";
import { relative, secondsLabel, shortHex, usdc, utc } from "./format";

describe("format", () => {
  it("renders USDC amounts with six-decimal precision and never rounds", () => {
    expect(usdc(1_000_000n)).toBe("1.00 USDC");
    expect(usdc("1")).toBe("0.000001 USDC");
    expect(usdc(123_456_789n)).toBe("123.456789 USDC");
    expect(usdc(100_000_000_000n)).toBe("100000.00 USDC");
  });

  it("shortens hashes without losing the ends", () => {
    const h = "0x" + "ab".repeat(32);
    expect(shortHex(h)).toBe("0xabab...abab");
    expect(shortHex("0x1234")).toBe("0x1234");
  });

  it("prints UTC timestamps in one fixed format and refuses nonsense", () => {
    expect(utc("2026-12-02T09:08:07.123Z")).toBe("2026-12-02 09:08:07 UTC");
    expect(utc(null)).toBe("Not available");
    expect(utc("not a date")).toBe("Not available");
  });

  it("describes elapsed time in the right unit", () => {
    const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    expect(relative(ago(5))).toBe("5 seconds ago");
    expect(relative(ago(61))).toBe("1 minute ago");
    expect(relative(ago(3 * 3600))).toBe("3 hours ago");
    expect(relative(new Date(Date.now() + 2 * 86_400_000).toISOString())).toBe("in 2 days");
  });

  it("says when there is not enough data instead of showing zero", () => {
    expect(secondsLabel(null)).toBe("Not enough completed payments");
    expect(secondsLabel(4.26)).toBe("4.3 s");
    expect(secondsLabel(150)).toBe("2.5 min");
  });
});
