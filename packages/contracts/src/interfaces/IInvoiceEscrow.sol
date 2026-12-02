// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { InvoiceTypes } from "../libraries/InvoiceTypes.sol";

/// @title IInvoiceEscrow
/// @notice Chain-local escrow interface. Callback functions carry the proxy-injected reactive address as
///         their first argument; the coordinator sends `address(0)` there.
interface IInvoiceEscrow {
    event DepositReceived(
        bytes32 indexed invoiceId,
        bytes32 indexed depositId,
        address indexed payer,
        bytes32 termsHash,
        uint256 amount,
        uint64 depositedAt
    );
    event OperationApplied(
        bytes32 indexed opId,
        bytes32 indexed invoiceId,
        uint8 indexed kind,
        bytes32 subjectId,
        bytes32 payloadHash,
        uint8 result,
        uint256 amount,
        address recipient
    );
    event OperationAcknowledged(bytes32 indexed opId, uint8 result);
    event LocalPhaseChanged(bytes32 indexed invoiceId, uint8 phase, uint64 version);
    event IntakePauseChanged(bool paused, uint64 epoch);

    struct LocalInvoiceView {
        bytes32 termsHash;
        uint256 due;
        address recipient;
        uint64 expiresAt;
        InvoiceTypes.LocalPhase phase;
        uint64 version;
        bytes32 winnerDepositId;
        uint32 depositCount;
    }

    struct DepositView {
        bytes32 invoiceId;
        address payer;
        address refundRecipient;
        uint256 received;
        uint256 released;
        uint256 refunded;
        uint64 depositedAt;
        InvoiceTypes.LocalOutcome outcome;
    }

    struct OperationResult {
        bytes32 invoiceId;
        bytes32 subjectId;
        bytes32 payloadHash;
        uint8 kind;
        uint8 result;
        uint256 amount;
        address recipient;
        bool done;
    }

    function prepareInvoice(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 termsHash,
        uint64 version,
        uint256 due,
        uint64 expiresAt,
        address merchantRecipient
    ) external;

    function openInvoice(address reactive, bytes32 opId, bytes32 invoiceId, bytes32 termsHash, uint64 version)
        external;

    function closeInvoice(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 termsHash,
        uint64 version,
        uint8 reason
    ) external;

    function deposit(bytes32 invoiceId, uint256 amount, bytes32 expectedTermsHash)
        external
        returns (bytes32 depositId);

    function executeRelease(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 depositId,
        bytes32 termsHash,
        uint256 amount
    ) external;

    function executeRefund(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 depositId,
        bytes32 termsHash,
        uint256 amount,
        uint8 reason
    ) external;

    function setIntakePaused(address reactive, bytes32 opId, bool paused, uint64 epoch) external;

    function coverDebt() external;

    function reemitDeposit(bytes32 depositId) external;

    function reemitOperationResult(bytes32 opId) external;

    function getLocalInvoice(bytes32 id) external view returns (LocalInvoiceView memory);

    function getDeposit(bytes32 id) external view returns (DepositView memory);

    function getOperationResult(bytes32 opId) external view returns (OperationResult memory);
}
