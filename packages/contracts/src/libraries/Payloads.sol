// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IInvoiceEscrow } from "../interfaces/IInvoiceEscrow.sol";

/// @title Payloads
/// @notice Canonical callback calldata builders. The coordinator sends exactly these bytes (with
///         `address(0)` first); the escrow rebuilds them from decoded arguments, normalising the
///         proxy-injected reactive address back to zero, to check and record the payload hash.
library Payloads {
    function prepare(
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 termsHash,
        uint64 version,
        uint256 due,
        uint64 expiresAt,
        address recipient
    ) internal pure returns (bytes memory) {
        return abi.encodeCall(
            IInvoiceEscrow.prepareInvoice,
            (address(0), opId, invoiceId, termsHash, version, due, expiresAt, recipient)
        );
    }

    function open(bytes32 opId, bytes32 invoiceId, bytes32 termsHash, uint64 version)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(IInvoiceEscrow.openInvoice, (address(0), opId, invoiceId, termsHash, version));
    }

    function close(bytes32 opId, bytes32 invoiceId, bytes32 termsHash, uint64 version, uint8 reason)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(
            IInvoiceEscrow.closeInvoice, (address(0), opId, invoiceId, termsHash, version, reason)
        );
    }

    function release(bytes32 opId, bytes32 invoiceId, bytes32 depositId, bytes32 termsHash, uint256 amount)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodeCall(
            IInvoiceEscrow.executeRelease, (address(0), opId, invoiceId, depositId, termsHash, amount)
        );
    }

    function refund(
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 depositId,
        bytes32 termsHash,
        uint256 amount,
        uint8 reason
    ) internal pure returns (bytes memory) {
        return abi.encodeCall(
            IInvoiceEscrow.executeRefund, (address(0), opId, invoiceId, depositId, termsHash, amount, reason)
        );
    }

    function pauseIntake(bytes32 opId, bool paused, uint64 epoch) internal pure returns (bytes memory) {
        return abi.encodeCall(IInvoiceEscrow.setIntakePaused, (address(0), opId, paused, epoch));
    }
}
