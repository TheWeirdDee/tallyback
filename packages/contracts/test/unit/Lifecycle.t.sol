// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

contract LifecycleTest is Harness {
    uint256 internal constant DUE = 10 * USDC;

    function _phase(bytes32 id) internal view returns (InvoiceTypes.InvoicePhase) {
        return coord.getInvoice(id).phase;
    }

    function _reason(bytes32 dep) internal view returns (InvoiceTypes.Reason) {
        return coord.getDepositDecision(dep).reason;
    }

    // ------------------------------------------------------------------ expiry (F07)

    function test_escrowRejectsDepositAtExpiryBoundary() public {
        bytes32 id = _registerOpen(bytes32(uint256(1)), DUE, 1 hours);
        uint64 expiresAt = coord.getInvoice(id).terms.expiresAt;
        bytes32 th = _termsHash(id);

        vm.warp(expiresAt - 1);
        vm.prank(alice);
        bytes32 dep = escB.deposit(id, DUE, th);
        assertTrue(dep != bytes32(0), "one second before expiry is accepted");

        vm.warp(expiresAt);
        uint256 before = tokB.balanceOf(bob);
        vm.prank(bob);
        vm.expectRevert(InvoiceEscrow.InvoiceExpired.selector);
        escB.deposit(id, DUE, th);
        assertEq(tokB.balanceOf(bob), before, "no tokens move on a rejected deposit");
    }

    function test_expireInvoiceNotDueReverts() public {
        bytes32 id = _registerOpen(bytes32(uint256(2)), DUE, 1 hours);
        vm.expectRevert(InvoiceCoordinator.NotExpirable.selector);
        coord.expireInvoice(id);
        vm.warp(coord.getInvoice(id).terms.expiresAt - 1);
        vm.expectRevert(InvoiceCoordinator.NotExpirable.selector);
        coord.expireInvoice(id);
    }

    function test_expireInvoiceIsPermissionlessWhenDue() public {
        bytes32 id = _registerOpen(bytes32(uint256(3)), DUE, 1 hours);
        vm.warp(coord.getInvoice(id).terms.expiresAt);
        vm.prank(carol);
        coord.expireInvoice(id);
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Expired));
        assertEq(coord.activeInvoices(), 0);
        pumpAll();
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
        assertEq(uint8(escU.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
    }

    function test_cronExpiresUnpaidInvoiceWithoutAnyUserCall() public {
        bytes32 id = _registerOpen(bytes32(uint256(4)), DUE, 1 hours);
        vm.warp(coord.getInvoice(id).terms.expiresAt + 1);
        _runCron();
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Expired), "cron closes the invoice");
        pumpAll();
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escB.deposit(id, DUE, th);
    }

    function test_neverActivatedInvoiceExpiresAndCannotReopen() public {
        bytes32 id = _register(bytes32(uint256(5)), DUE, 1 hours, 3);
        // Prepare callbacks are requested but never delivered in time.
        uint64 expiresAt = coord.getInvoice(id).terms.expiresAt;
        vm.warp(expiresAt);
        _runCron();
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Expired));
        // Late PREPARE acks arriving now must not open it.
        pumpAll();
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Expired));
        assertEq(coord.getInvoice(id).openAckMask, 0);
    }

    function test_deliveryDelayedPreExpiryDepositIsRefundedAsExpired() public {
        bytes32 id = _registerOpen(bytes32(uint256(6)), DUE, 1 hours);
        uint64 expiresAt = coord.getInvoice(id).terms.expiresAt;
        vm.warp(expiresAt - 1);
        uint256 aliceBefore = tokB.balanceOf(alice);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        // Reactive observes only after the coordinator deadline has passed.
        vm.warp(expiresAt + 5);
        observe(_pendingIndex(0));
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Expired));
        assertEq(uint8(_reason(dep)), uint8(InvoiceTypes.Reason.Expired));
        assertEq(uint8(coord.getDepositDecision(dep).decision), uint8(InvoiceTypes.Decision.Refund));
        pumpAll();
        assertEq(tokB.balanceOf(alice), aliceBefore, "refunded in full");
        assertEq(tokB.balanceOf(recipB), 0);
    }

    function test_depositTimestampAtOrAfterExpiryIsRefundedButInvoiceStaysOpen() public {
        bytes32 id = _registerOpen(bytes32(uint256(7)), DUE, 1 hours);
        uint64 expiresAt = coord.getInvoice(id).terms.expiresAt;
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        // Forge an observation whose origin timestamp is >= expiry while Lasna time is still before it
        // (clock skew between chains). Only that deposit is refunded; the global phase does not move.
        IReactive.LogRecord memory r = obs[_pendingIndex(0)].log;
        (bytes32 th, uint256 amount,) = abi.decode(r.data, (bytes32, uint256, uint256));
        r.data = abi.encode(th, amount, uint256(expiresAt));
        r.topic2 = uint256(keccak256("skewed-deposit"));
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        bytes32 skewed = keccak256("skewed-deposit");
        assertEq(uint8(_reason(skewed)), uint8(InvoiceTypes.Reason.Expired));
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Open), "global phase unchanged");
        // The real deposit still settles the invoice.
        observe(_pendingIndex(0));
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
    }

    function test_committedWinnerIsNotAffectedByExpiry() public {
        bytes32 id = _registerOpen(bytes32(uint256(8)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        cronOn = false;
        observe(_pendingIndex(0));
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Committed));
        // Release callback requested but not yet delivered; the deadline passes.
        vm.warp(coord.getInvoice(id).terms.expiresAt + 1 days);
        _runCron();
        coord.processDue(8);
        assertEq(
            uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Committed), "no timeout refund of the winner"
        );
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
        cronOn = true;
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE, "release still completes after the deadline");
    }

    function test_expiryQueueIsBoundedPerCall() public {
        for (uint256 i = 0; i < 10; i++) {
            _register(bytes32(i + 50), DUE, 1 hours, 1);
        }
        vm.warp(_now() + 2 hours);
        uint256 before = coord.activeInvoices();
        assertEq(before, 10);
        coord.processDue(1);
        assertEq(coord.activeInvoices(), before - 1, "one job per call when maxJobs == 1");
        // The cap (8 real jobs, alternating expiries and CLOSE dispatches) bounds a single call, so
        // one call cannot finish everything; repeated calls drain the queue.
        coord.processDue(type(uint16).max);
        assertGt(coord.activeInvoices(), 0, "a single call is bounded by the job cap");
        for (uint256 i = 0; i < 5 && coord.activeInvoices() > 0; i++) {
            coord.processDue(type(uint16).max);
        }
        assertEq(coord.activeInvoices(), 0, "repeated calls continue the backlog");
    }

    // ------------------------------------------------------------------ cancellation (F08)

    function test_merchantCancelsOpenInvoice() public {
        bytes32 id = _registerOpen(bytes32(uint256(20)), DUE, 1 hours);
        vm.prank(merchant);
        coord.cancelInvoice(id);
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Cancelled));
        assertEq(coord.activeInvoices(), 0);
        pumpAll();
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escB.deposit(id, DUE, th);
    }

    function test_onlyMerchantCanCancel() public {
        bytes32 id = _registerOpen(bytes32(uint256(21)), DUE, 1 hours);
        vm.prank(alice);
        vm.expectRevert(InvoiceCoordinator.NotMerchant.selector);
        coord.cancelInvoice(id);
        vm.expectRevert(InvoiceCoordinator.UnknownInvoice.selector);
        coord.cancelInvoice(bytes32(uint256(1234)));
    }

    function test_cancelTwiceRejected() public {
        bytes32 id = _registerOpen(bytes32(uint256(22)), DUE, 1 hours);
        vm.startPrank(merchant);
        coord.cancelInvoice(id);
        vm.expectRevert(InvoiceCoordinator.NotCancellable.selector);
        coord.cancelInvoice(id);
        vm.stopPrank();
    }

    function test_paymentAcceptedBeforeCancelWins() public {
        bytes32 id = _registerOpen(bytes32(uint256(23)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        observe(_pendingIndex(0)); // committed first
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.AlreadyCommitted.selector);
        coord.cancelInvoice(id);
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE, "invoice settles");
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
    }

    function test_cancelProcessedBeforePendingDepositRefundsIt() public {
        bytes32 id = _registerOpen(bytes32(uint256(24)), DUE, 1 hours);
        uint256 aliceBefore = tokB.balanceOf(alice);
        // The deposit is accepted by the escrow, but Lasna processes the cancellation first.
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        vm.prank(merchant);
        coord.cancelInvoice(id);
        observe(_pendingIndex(0));
        assertEq(uint8(_reason(dep)), uint8(InvoiceTypes.Reason.Cancelled));
        assertEq(coord.getInvoice(id).winnerDepositId, bytes32(0));
        pumpAll();
        assertEq(tokB.balanceOf(alice), aliceBefore);
        assertEq(tokB.balanceOf(recipB), 0);
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Cancelled));
    }

    function test_cancelOfDueInvoiceBecomesExpiry() public {
        bytes32 id = _registerOpen(bytes32(uint256(25)), DUE, 1 hours);
        vm.warp(coord.getInvoice(id).terms.expiresAt + 1);
        vm.prank(merchant);
        coord.cancelInvoice(id);
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Expired));
    }

    function test_cancelDuringActivationSupersedesPendingPrepareAndOpen() public {
        bytes32 id = _register(bytes32(uint256(26)), DUE, 1 hours, 3);
        vm.prank(merchant);
        coord.cancelInvoice(id);
        bytes32 prepB = InvoiceTypes.opId(address(coord), id, BASE_ID, InvoiceTypes.OpKind.Prepare, id, 1);
        // Superseding is lazy: the stale PREPARE stops the first time it comes up for retry.
        vm.warp(_now() + 31);
        coord.processDue(8);
        assertEq(uint8(coord.getOperation(prepB).state), uint8(InvoiceTypes.OpState.Superseded));
        pumpAll();
        assertEq(uint8(_phase(id)), uint8(InvoiceTypes.InvoicePhase.Cancelled));
        assertEq(coord.getInvoice(id).openAckMask, 0);
        vm.expectRevert(InvoiceCoordinator.NotRetryable.selector);
        coord.retryOperation(prepB);
    }

    function test_afterCancelNewDepositsAreRefundedWithCancelledReason() public {
        bytes32 id = _registerOpen(bytes32(uint256(27)), DUE, 1 hours);
        // Deposit lands on Unichain while CLOSE has not been delivered there yet.
        vm.prank(merchant);
        coord.cancelInvoice(id);
        bytes32 dep = _depositU(bob, id, 3 * USDC);
        pumpAll();
        assertEq(uint8(_reason(dep)), uint8(InvoiceTypes.Reason.Cancelled));
        assertEq(tokU.balanceOf(address(escU)), 0);
    }
}
