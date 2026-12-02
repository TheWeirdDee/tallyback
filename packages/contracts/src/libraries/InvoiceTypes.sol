// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title InvoiceTypes
/// @notice Canonical structs, enums, domain separators and identifier derivations shared by the
///         Lasna coordinator and the chain-local escrows. Field order is canonical for v1.
library InvoiceTypes {
    /*//////////////////////////////////////////////////////////////
                                DOMAINS
    //////////////////////////////////////////////////////////////*/

    bytes32 internal constant INVOICE_DOMAIN_V1 = keccak256(bytes("tallyback.invoice.v1"));
    bytes32 internal constant TERMS_DOMAIN_V1 = keccak256(bytes("tallyback.terms.v1"));
    bytes32 internal constant DEPOSIT_DOMAIN_V1 = keccak256(bytes("tallyback.deposit.v1"));
    bytes32 internal constant OP_DOMAIN_V1 = keccak256(bytes("tallyback.operation.v1"));

    /*//////////////////////////////////////////////////////////////
                                 TYPES
    //////////////////////////////////////////////////////////////*/

    /// @notice Immutable commercial terms of an invoice. `chainMask` bit0 = Base, bit1 = Unichain.
    struct Terms {
        address merchant;
        bytes32 salt;
        uint256 amount;
        uint64 expiresAt;
        uint8 chainMask;
        address baseRecipient;
        address unichainRecipient;
        bytes32 metadataHash;
    }

    enum InvoicePhase {
        None,
        Preparing,
        Open,
        Committed,
        Expired,
        Cancelled
    }

    enum LocalPhase {
        None,
        Prepared,
        Open,
        Closed
    }

    enum Decision {
        None,
        Accept,
        Refund
    }

    enum Reason {
        None,
        Winner,
        Duplicate,
        Underpaid,
        Expired,
        Cancelled,
        InvalidTerms
    }

    enum OpKind {
        None,
        Prepare,
        Open,
        Close,
        Release,
        Refund,
        PauseIntake
    }

    /// @notice Local outcome classification of a deposit inside an escrow, set before any transfer.
    enum LocalOutcome {
        None,
        Winner,
        Loser
    }

    /// @notice Operation lifecycle on the coordinator.
    enum OpState {
        None,
        Queued,
        Requested,
        Acked,
        Superseded,
        NeedsAttention
    }

    /*//////////////////////////////////////////////////////////////
                               CONSTANTS
    //////////////////////////////////////////////////////////////*/

    uint8 internal constant RESULT_APPLIED = 1;
    uint8 internal constant RESULT_STALE_IGNORED = 2;

    uint8 internal constant CHAIN_BASE = 0;
    uint8 internal constant CHAIN_UNICHAIN = 1;
    uint8 internal constant CHAIN_COUNT = 2;

    /// @dev Versions are monotonic per invoice and never reused: prepare=1, open=2, close=3.
    uint64 internal constant VERSION_PREPARE = 1;
    uint64 internal constant VERSION_OPEN = 2;
    uint64 internal constant VERSION_CLOSE = 3;

    /// @dev 1.000000 USDC and 100,000.000000 USDC (6 decimals).
    uint256 internal constant MIN_INVOICE_AMOUNT = 1_000_000;
    uint256 internal constant MAX_INVOICE_AMOUNT = 100_000_000_000;
    /// @dev A deposit may be as small as one base unit and as large as the invoice maximum.
    uint256 internal constant MIN_DEPOSIT_AMOUNT = 1;
    uint256 internal constant MAX_DEPOSIT_AMOUNT = 100_000_000_000;

    /*//////////////////////////////////////////////////////////////
                              DERIVATIONS
    //////////////////////////////////////////////////////////////*/

    function invoiceId(address coordinator, address merchant, bytes32 salt) internal view returns (bytes32) {
        return keccak256(abi.encode(INVOICE_DOMAIN_V1, block.chainid, coordinator, merchant, salt));
    }

    function termsHash(
        bytes32 id,
        Terms memory t,
        address baseEscrow,
        address unichainEscrow,
        address baseToken,
        address unichainToken
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                TERMS_DOMAIN_V1,
                id,
                t.merchant,
                t.salt,
                t.amount,
                t.expiresAt,
                t.chainMask,
                t.baseRecipient,
                t.unichainRecipient,
                t.metadataHash,
                baseEscrow,
                unichainEscrow,
                baseToken,
                unichainToken
            )
        );
    }

    function depositId(uint256 chainId, address escrow, uint256 nonce) internal pure returns (bytes32) {
        return keccak256(abi.encode(DEPOSIT_DOMAIN_V1, chainId, escrow, nonce));
    }

    /// @param destinationChainId chain the callback is delivered to (Lasna chain id for none).
    function opId(
        address coordinator,
        bytes32 invoice,
        uint256 destinationChainId,
        OpKind kind,
        bytes32 subjectId,
        uint64 version
    ) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(OP_DOMAIN_V1, coordinator, invoice, destinationChainId, kind, subjectId, version)
        );
    }
}
