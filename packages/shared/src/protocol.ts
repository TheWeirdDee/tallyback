import {
  type Address,
  type Hex,
  encodeAbiParameters,
  keccak256,
  parseAbiParameters,
  toBytes,
} from "viem";
import { LASNA_ID } from "./chains";

/** Numeric values mirror the Solidity enums in InvoiceTypes.sol. */
export const InvoicePhase = {
  None: 0,
  Preparing: 1,
  Open: 2,
  Committed: 3,
  Expired: 4,
  Cancelled: 5,
} as const;
export type InvoicePhaseValue = (typeof InvoicePhase)[keyof typeof InvoicePhase];

export const LocalPhase = { None: 0, Prepared: 1, Open: 2, Closed: 3 } as const;
export const Decision = { None: 0, Accept: 1, Refund: 2 } as const;
export const Reason = {
  None: 0,
  Winner: 1,
  Duplicate: 2,
  Underpaid: 3,
  Expired: 4,
  Cancelled: 5,
  InvalidTerms: 6,
} as const;
export const OpKind = {
  None: 0,
  Prepare: 1,
  Open: 2,
  Close: 3,
  Release: 4,
  Refund: 5,
  PauseIntake: 6,
} as const;
export const OpState = {
  None: 0,
  Queued: 1,
  Requested: 2,
  Acked: 3,
  Superseded: 4,
  NeedsAttention: 5,
} as const;
export const RESULT_APPLIED = 1;
export const RESULT_STALE_IGNORED = 2;

export const INVOICE_PHASE_NAMES: Record<number, string> = {
  0: "None",
  1: "Preparing",
  2: "Open",
  3: "Committed",
  4: "Expired",
  5: "Cancelled",
};
export const REASON_NAMES: Record<number, string> = {
  0: "None",
  1: "Winner",
  2: "Duplicate",
  3: "Underpaid",
  4: "Expired",
  5: "Cancelled",
  6: "InvalidTerms",
};
export const OP_KIND_NAMES: Record<number, string> = {
  0: "None",
  1: "Prepare",
  2: "Open",
  3: "Close",
  4: "Release",
  5: "Refund",
  6: "PauseIntake",
};
export const OP_STATE_NAMES: Record<number, string> = {
  0: "None",
  1: "Queued",
  2: "Requested",
  3: "Acked",
  4: "Superseded",
  5: "NeedsAttention",
};

export interface Terms {
  merchant: Address;
  salt: Hex;
  amount: bigint;
  expiresAt: bigint;
  chainMask: number;
  baseRecipient: Address;
  unichainRecipient: Address;
  metadataHash: Hex;
}

export const INVOICE_DOMAIN_V1 = keccak256(toBytes("tallyback.invoice.v1"));
export const TERMS_DOMAIN_V1 = keccak256(toBytes("tallyback.terms.v1"));
export const DEPOSIT_DOMAIN_V1 = keccak256(toBytes("tallyback.deposit.v1"));
export const OP_DOMAIN_V1 = keccak256(toBytes("tallyback.operation.v1"));

/** keccak256(abi.encode(INVOICE_DOMAIN_V1, chainid, coordinator, merchant, salt)) */
export function computeInvoiceId(args: {
  coordinator: Address;
  merchant: Address;
  salt: Hex;
  coordinatorChainId?: number;
}): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, uint256, address, address, bytes32"), [
      INVOICE_DOMAIN_V1,
      BigInt(args.coordinatorChainId ?? LASNA_ID),
      args.coordinator,
      args.merchant,
      args.salt,
    ]),
  );
}

export interface RegistryForHash {
  baseEscrow: Address;
  unichainEscrow: Address;
  baseToken: Address;
  unichainToken: Address;
}

export function computeTermsHash(invoiceId: Hex, t: Terms, r: RegistryForHash): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        "bytes32, bytes32, address, bytes32, uint256, uint64, uint8, address, address, bytes32, address, address, address, address",
      ),
      [
        TERMS_DOMAIN_V1,
        invoiceId,
        t.merchant,
        t.salt,
        t.amount,
        t.expiresAt,
        t.chainMask,
        t.baseRecipient,
        t.unichainRecipient,
        t.metadataHash,
        r.baseEscrow,
        r.unichainEscrow,
        r.baseToken,
        r.unichainToken,
      ],
    ),
  );
}

export function computeDepositId(chainId: number, escrow: Address, nonce: bigint): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, uint256, address, uint256"), [
      DEPOSIT_DOMAIN_V1,
      BigInt(chainId),
      escrow,
      nonce,
    ]),
  );
}

export function computeOpId(args: {
  coordinator: Address;
  invoiceId: Hex;
  destinationChainId: number;
  kind: number;
  subjectId: Hex;
  version: bigint;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("bytes32, address, bytes32, uint256, uint8, bytes32, uint64"),
      [
        OP_DOMAIN_V1,
        args.coordinator,
        args.invoiceId,
        BigInt(args.destinationChainId),
        args.kind,
        args.subjectId,
        args.version,
      ],
    ),
  );
}

/** Event signatures: the coordinator subscribes to exactly these two topic0 values per escrow. */
export const DEPOSIT_RECEIVED_SIG =
  "DepositReceived(bytes32,bytes32,address,bytes32,uint256,uint64)";
export const OPERATION_APPLIED_SIG =
  "OperationApplied(bytes32,bytes32,uint8,bytes32,bytes32,uint8,uint256,address)";
export const DEPOSIT_RECEIVED_TOPIC = keccak256(toBytes(DEPOSIT_RECEIVED_SIG));
export const OPERATION_APPLIED_TOPIC = keccak256(toBytes(OPERATION_APPLIED_SIG));
