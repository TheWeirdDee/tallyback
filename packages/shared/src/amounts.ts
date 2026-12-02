/** USDC has 6 decimals (verified on-chain on both networks). All amounts are integer base units. */
export const USDC_DECIMALS = 6;
export const UNIT = 10n ** BigInt(USDC_DECIMALS);

export const MIN_INVOICE_RAW = 1n * UNIT;
export const MAX_INVOICE_RAW = 100_000n * UNIT;
export const MIN_DEPOSIT_RAW = 1n;
export const MAX_DEPOSIT_RAW = 100_000n * UNIT;

const AMOUNT_RE = /^(\d{1,9})(?:\.(\d{1,6}))?$/;

/** Parses a human decimal such as "10", "10.5" or "0.000001" into base units. No floats. */
export function parseUsdc(input: string): bigint | null {
  const m = AMOUNT_RE.exec(input.trim());
  if (!m) return null;
  const whole = BigInt(m[1]!);
  const frac = (m[2] ?? "").padEnd(USDC_DECIMALS, "0");
  return whole * UNIT + BigInt(frac === "" ? "0" : frac);
}

/** Formats base units as a decimal string with at least two and at most six decimals. */
export function formatUsdc(raw: bigint): string {
  const negative = raw < 0n;
  const v = negative ? -raw : raw;
  const whole = v / UNIT;
  let frac = (v % UNIT).toString().padStart(USDC_DECIMALS, "0");
  frac = frac.replace(/0+$/, "");
  if (frac.length < 2) frac = frac.padEnd(2, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

export function formatUsdcLabel(raw: bigint): string {
  return `${formatUsdc(raw)} USDC`;
}

export const RAW_AMOUNT_RE = /^(0|[1-9]\d{0,77})$/;

export function parseRaw(input: string): bigint | null {
  if (!RAW_AMOUNT_RE.test(input)) return null;
  const v = BigInt(input);
  return v <= (1n << 256n) - 1n ? v : null;
}

export function isValidInvoiceAmount(raw: bigint): boolean {
  return raw >= MIN_INVOICE_RAW && raw <= MAX_INVOICE_RAW;
}

/** Decimal-string quantity, e.g. "1", "2.5". Used by line items. */
const QTY_RE = /^(\d{1,9})(?:\.(\d{1,6}))?$/;
export function parseQuantity(input: string): { scaled: bigint; scale: bigint } | null {
  const m = QTY_RE.exec(input.trim());
  if (!m) return null;
  const frac = m[2] ?? "";
  const scale = 10n ** BigInt(frac.length);
  return { scaled: BigInt(m[1]! + frac), scale };
}

/** quantity * unit price, exactly; returns null when the result is not a whole base unit. */
export function lineAmountRaw(quantity: string, unitAmountRaw: bigint): bigint | null {
  const q = parseQuantity(quantity);
  if (!q) return null;
  const total = q.scaled * unitAmountRaw;
  if (total % q.scale !== 0n) return null;
  return total / q.scale;
}
