// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IInvoiceEscrow } from "../../src/interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";
import { MockProxy } from "../mocks/MockProxy.sol";

/// @notice The default callback gas limits must cover each escrow callback plus the live proxy's own
///         overhead. The first live deployment used 250k to 350k limits; every delivery ran out of gas
///         inside the proxy (CallbackFailure) and no invoice ever left PREPARING. These tests drive
///         every operation kind through the metered proxy double and require headroom on top.
contract CallbackGasTest is Harness {
    uint256 internal constant DUE = 10 * USDC;
    /// @dev Required margin over the measured escrow execution (live USDC and cold storage cost more
    ///      than the doubles here).
    uint256 internal constant HEADROOM_PCT = 150;

    uint256[7] internal maxUsed;
    uint256 internal delivered;

    function _kindOf(bytes memory payload) internal pure returns (InvoiceTypes.OpKind) {
        bytes4 sel;
        assembly ("memory-safe") {
            sel := mload(add(payload, 32))
        }
        if (sel == IInvoiceEscrow.prepareInvoice.selector) return InvoiceTypes.OpKind.Prepare;
        if (sel == IInvoiceEscrow.openInvoice.selector) return InvoiceTypes.OpKind.Open;
        if (sel == IInvoiceEscrow.closeInvoice.selector) return InvoiceTypes.OpKind.Close;
        if (sel == IInvoiceEscrow.executeRelease.selector) return InvoiceTypes.OpKind.Release;
        if (sel == IInvoiceEscrow.executeRefund.selector) return InvoiceTypes.OpKind.Refund;
        if (sel == IInvoiceEscrow.setIntakePaused.selector) return InvoiceTypes.OpKind.PauseIntake;
        return InvoiceTypes.OpKind.None;
    }

    /// @dev Delivers every pending callback under the metered proxy, requiring success, and records
    ///      the escrow execution gas per kind.
    function _deliverMeasured() internal {
        uint256 end = sys.callbackCount();
        for (uint256 i = cbCursor; i < end; i++) {
            ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(i);
            MockProxy p = c.chainId == BASE_ID ? proxyB : proxyU;
            (bool ok,) = p.deliverMetered(c.recipient, address(coord), c.payload, c.gasLimit);
            InvoiceTypes.OpKind k = _kindOf(c.payload);
            assertTrue(ok, "callback must succeed within its configured gas limit");
            uint256 used = p.lastUsed();
            if (used > maxUsed[uint8(k)]) maxUsed[uint8(k)] = used;
            delivered++;
        }
        cbCursor = end;
    }

    function _pump() internal {
        for (uint256 round = 0; round < 40; round++) {
            capture();
            _runCron();
            if (pendingObservations() == 0 && callbacksPending() == 0) return;
            observeAll();
            _deliverMeasured();
        }
        revert("pump did not quiesce");
    }

    function test_defaultCallbackGasCoversEveryKindWithHeadroom() public {
        // Prepare and Open on both chains.
        bytes32 id = _register(bytes32(uint256(1)), DUE, 1 hours, 3);
        _pump();
        // Winner with excess on Base (Release + Refund), duplicate on Unichain (Refund), then Close.
        _depositB(alice, id, 25 * USDC);
        _depositU(bob, id, DUE);
        _pump();
        // Intake pause and resume.
        vm.prank(operator);
        coord.setIntakePaused(true);
        _pump();

        assertGt(delivered, 8, "every kind was delivered");
        for (uint8 k = 1; k < 7; k++) {
            uint256 used = maxUsed[k];
            assertGt(used, 0, "kind was exercised");
            uint256 needed = (used * HEADROOM_PCT) / 100 + proxyB.PROXY_OVERHEAD();
            emit log_named_uint(string.concat("kind ", vm.toString(k), " escrow gas"), used);
            emit log_named_uint(string.concat("kind ", vm.toString(k), " limit"), coord.callbackGas(k));
            assertGe(coord.callbackGas(k), needed, "default callback gas leaves too little headroom");
        }
    }

    /// @dev Regression for the first live deployment: its limits fail under the live proxy overhead.
    function test_firstDeploymentLimitsFailLikeLive() public {
        vm.prank(operator);
        coord.setCallbackGas(InvoiceTypes.OpKind.Prepare, 300_000);
        _register(bytes32(uint256(2)), DUE, 1 hours, 1);
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(sys.callbackCount() - 1);
        (bool ok,) = proxyB.deliverMetered(c.recipient, address(coord), c.payload, c.gasLimit);
        assertFalse(ok, "300k is not enough for prepareInvoice through the live proxy");
    }
}
