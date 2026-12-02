// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test } from "forge-std/Test.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

/// @notice Fixed identifier vectors shared with the TypeScript package, so ids computed off-chain by
///         the API and indexer provably match the contract derivations.
contract VectorsTest is Test {
    address internal constant COORD = 0x1111111111111111111111111111111111111111;
    address internal constant MERCHANT = 0x2222222222222222222222222222222222222222;
    bytes32 internal constant SALT = bytes32(uint256(0xabc123));

    function _terms() internal pure returns (InvoiceTypes.Terms memory) {
        return InvoiceTypes.Terms({
            merchant: MERCHANT,
            salt: SALT,
            amount: 12_500_000,
            expiresAt: 1_900_000_000,
            chainMask: 3,
            baseRecipient: 0x3333333333333333333333333333333333333333,
            unichainRecipient: 0x4444444444444444444444444444444444444444,
            metadataHash: keccak256("meta")
        });
    }

    function test_vectors() public {
        vm.chainId(5_318_007);
        bytes32 id = InvoiceTypes.invoiceId(COORD, MERCHANT, SALT);
        bytes32 th = InvoiceTypes.termsHash(
            id,
            _terms(),
            0x5555555555555555555555555555555555555555,
            0x6666666666666666666666666666666666666666,
            0x7777777777777777777777777777777777777777,
            0x8888888888888888888888888888888888888888
        );
        bytes32 dep = InvoiceTypes.depositId(84_532, 0x5555555555555555555555555555555555555555, 7);
        bytes32 op = InvoiceTypes.opId(COORD, id, 84_532, InvoiceTypes.OpKind.Release, dep, 1);
        assertEq(id, 0x0a3f3be0dcfbba0569ad9813b70df6ac7fbab14a9be42373df0860597b4e1ea0);
        assertEq(th, 0xd6da50c8dc8ff0ce2be5580ca48ad82693026c21ccb431889a583c914874ce3c);
        assertEq(dep, 0x44d16dda9c59e8049cc64d490bcd07fb236d2b8bdc42c901437152b2add942ab);
        assertEq(op, 0xc8cddedc2fb9699a651fa43f4c9358af82382a9e8edf2ca42ce38e186a55655b);
    }
}
