import { describe, expect, it } from "vitest";
import {
  computeDepositId,
  computeInvoiceId,
  computeOpId,
  computeTermsHash,
  OpKind,
  DEPOSIT_RECEIVED_TOPIC,
  OPERATION_APPLIED_TOPIC,
  type Terms,
} from "../src";
import { keccak256, toBytes } from "viem";

// Vectors produced by packages/contracts/test/unit/Vectors.t.sol (Solidity is the source of truth).
const COORD = "0x1111111111111111111111111111111111111111" as const;
const MERCHANT = "0x2222222222222222222222222222222222222222" as const;
const SALT = "0x0000000000000000000000000000000000000000000000000000000000abc123" as const;

const terms: Terms = {
  merchant: MERCHANT,
  salt: SALT,
  amount: 12_500_000n,
  expiresAt: 1_900_000_000n,
  chainMask: 3,
  baseRecipient: "0x3333333333333333333333333333333333333333",
  unichainRecipient: "0x4444444444444444444444444444444444444444",
  metadataHash: keccak256(toBytes("meta")),
};
const registry = {
  baseEscrow: "0x5555555555555555555555555555555555555555",
  unichainEscrow: "0x6666666666666666666666666666666666666666",
  baseToken: "0x7777777777777777777777777777777777777777",
  unichainToken: "0x8888888888888888888888888888888888888888",
} as const;

describe("protocol identifiers match Solidity", () => {
  const id = computeInvoiceId({ coordinator: COORD, merchant: MERCHANT, salt: SALT });
  it("invoice id", () => {
    expect(id).toBe("0x0a3f3be0dcfbba0569ad9813b70df6ac7fbab14a9be42373df0860597b4e1ea0");
  });
  it("terms hash", () => {
    expect(computeTermsHash(id, terms, registry)).toBe(
      "0xd6da50c8dc8ff0ce2be5580ca48ad82693026c21ccb431889a583c914874ce3c",
    );
  });
  it("deposit id", () => {
    const dep = computeDepositId(84532, registry.baseEscrow, 7n);
    expect(dep).toBe("0x44d16dda9c59e8049cc64d490bcd07fb236d2b8bdc42c901437152b2add942ab");
    expect(
      computeOpId({
        coordinator: COORD,
        invoiceId: id,
        destinationChainId: 84532,
        kind: OpKind.Release,
        subjectId: dep,
        version: 1n,
      }),
    ).toBe("0xc8cddedc2fb9699a651fa43f4c9358af82382a9e8edf2ca42ce38e186a55655b");
  });
  it("event topics", () => {
    expect(DEPOSIT_RECEIVED_TOPIC).toBe(
      keccak256(toBytes("DepositReceived(bytes32,bytes32,address,bytes32,uint256,uint64)")),
    );
    expect(OPERATION_APPLIED_TOPIC).toBe(
      keccak256(
        toBytes("OperationApplied(bytes32,bytes32,uint8,bytes32,bytes32,uint8,uint256,address)"),
      ),
    );
  });
});
