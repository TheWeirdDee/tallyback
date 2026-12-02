import { formatUsdc } from "@tallyback/shared";

export const usdc = (raw: string | bigint) => `${formatUsdc(BigInt(raw))} USDC`;

export function shortHex(v: string, head = 6, tail = 4): string {
  return v.length <= head + tail + 2 ? v : `${v.slice(0, head)}...${v.slice(-tail)}`;
}

/** UTC timestamp in a fixed, unambiguous format. */
export function utc(iso: string | Date | null | undefined): string {
  if (!iso) return "Not available";
  const d = typeof iso === "string" ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return "Not available";
  return `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

export function relative(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  const abs = Math.abs(s);
  const u =
    abs < 60
      ? [abs, "second"]
      : abs < 3600
        ? [Math.round(abs / 60), "minute"]
        : abs < 86400
          ? [Math.round(abs / 3600), "hour"]
          : [Math.round(abs / 86400), "day"];
  const txt = `${u[0]} ${u[1]}${u[0] === 1 ? "" : "s"}`;
  return s >= 0 ? `${txt} ago` : `in ${txt}`;
}

export function secondsLabel(s: number | null): string {
  if (s === null) return "Not enough completed payments";
  if (s < 90) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  return `${(s / 60).toFixed(1)} min`;
}
