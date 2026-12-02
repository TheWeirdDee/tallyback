// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

/// @notice Measures gas of reactive-side entry points against the documented 900,000 gas cap for a
///         reactive transaction. The system contract is a test double, so this bounds only this
///         contract's own work; the live cost of `requestCallbackV_1_0` is measured on Lasna.
contract GasBudgetTest is Harness {
    uint256 internal constant DUE = 10 * USDC;
    uint256 internal constant CAP = 900_000;

    /// @dev Measures only the `react` call: the log is copied to memory first and the system double is
    ///      switched to lean mode so its own bookkeeping is not attributed to the coordinator.
    function _measure(uint256 obsIdx) internal returns (uint256 used) {
        IReactive.LogRecord memory r = obs[obsIdx].log;
        sys.setLean(true);
        vm.prank(SYSTEM_ADDR);
        uint256 g = gasleft();
        coord.react(r);
        used = g - gasleft();
        sys.setLean(false);
        obs[obsIdx].consumed = true;
    }

    function test_gas_winnerWithExcess() public {
        bytes32 id = _registerOpen(bytes32(uint256(1)), DUE, 1 hours);
        _depositB(alice, id, 25 * USDC);
        capture();
        uint256 used = _measure(_pendingIndex(0));
        emit log_named_uint("react(DepositReceived) winner + excess + 2 close ops (gas)", used);
        assertLt(used, CAP / 2, "keeps at least 2x headroom for the real system contract");
    }

    function test_gas_loserRefund() public {
        bytes32 id = _registerOpen(bytes32(uint256(2)), DUE, 1 hours);
        _depositB(alice, id, DUE);
        _depositU(bob, id, DUE);
        capture();
        observe(_pendingIndex(0));
        uint256 used = _measure(_pendingIndex(0));
        emit log_named_uint("react(DepositReceived) duplicate refund (gas)", used);
        assertLt(used, CAP / 2);
    }

    function test_gas_ack() public {
        bytes32 id = _register(bytes32(uint256(3)), DUE, 1 hours, 3);
        capture();
        deliver(0);
        deliver(1);
        capture();
        observe(_pendingIndex(0));
        uint256 used = _measure(_pendingIndex(0)); // second prepare ack opens the invoice
        emit log_named_uint("react(OperationApplied) prepare ack that opens (gas)", used);
        assertLt(used, CAP / 2);
        id;
    }

    function test_gas_cronTickWithBacklog() public {
        for (uint256 i = 0; i < 6; i++) {
            _registerOpen(bytes32(i + 10), DUE, 1 hours);
        }
        vm.warp(_now() + 2 hours);
        sys.setLean(true);
        uint256 g = gasleft();
        _runCron();
        uint256 used = g - gasleft();
        emit log_named_uint("cron tick, 4 jobs of backlog (gas)", used);
        assertLt(used, CAP, "a cron tick must stay within the reactive transaction cap");
    }

    function test_gas_register() public {
        uint256 g = gasleft();
        _register(bytes32(uint256(99)), DUE, 1 hours, 3);
        emit log_named_uint("registerInvoice, both chains (gas)", g - gasleft());
    }
}
