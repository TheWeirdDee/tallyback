import { type Hex, decodeEventLog } from "viem";
import { invoiceCoordinatorAbi, invoiceEscrowAbi } from "./generated/abi";

export type DecodedValue = string | number | boolean;
export interface DecodedEvent {
  name: string;
  args: Record<string, DecodedValue>;
  /** Canonical on-chain invoice id when the event concerns one. */
  invoiceId: Hex | null;
}

export interface RawLog {
  topics: readonly Hex[];
  data: Hex;
}

function normalise(args: Record<string, unknown>): Record<string, DecodedValue> {
  const out: Record<string, DecodedValue> = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === "bigint") out[k] = v.toString();
    else if (typeof v === "string") out[k] = v.startsWith("0x") ? v.toLowerCase() : v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else out[k] = String(v);
  }
  return out;
}

function toDecoded(name: string, args: Record<string, unknown>): DecodedEvent {
  const a = normalise(args);
  const invoiceId =
    typeof a.invoiceId === "string" && /^0x[0-9a-f]{64}$/.test(a.invoiceId)
      ? (a.invoiceId as Hex)
      : null;
  // Operations tied to the intake pause carry a zero invoice id.
  const isZero = invoiceId !== null && /^0x0{64}$/.test(invoiceId);
  return { name, args: a, invoiceId: isZero ? null : invoiceId };
}

/** Decodes a log emitted by InvoiceCoordinator. Returns null for logs that are not part of the ABI. */
export function decodeCoordinatorLog(log: RawLog): DecodedEvent | null {
  try {
    const d = decodeEventLog({
      abi: invoiceCoordinatorAbi,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
      strict: true,
    });
    return toDecoded(d.eventName as string, (d.args ?? {}) as Record<string, unknown>);
  } catch {
    return null;
  }
}

/** Decodes a log emitted by InvoiceEscrow. */
export function decodeEscrowLog(log: RawLog): DecodedEvent | null {
  try {
    const d = decodeEventLog({
      abi: invoiceEscrowAbi,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
      strict: true,
    });
    return toDecoded(d.eventName as string, (d.args ?? {}) as Record<string, unknown>);
  } catch {
    return null;
  }
}
