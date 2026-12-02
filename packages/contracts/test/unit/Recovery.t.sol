// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

contract RecoveryTest is Harness {
    uint256 internal constant DUE = 10 * USDC;

    function _op(bytes32 opId) internal view returns (InvoiceCoordinator.OperationView memory) {
        return coord.getOperation(opId);
    }

    /// @dev Settles a Base deposit decision but withholds callback delivery. Returns (invoice, deposit, releaseOp).
    function _committedWithoutDelivery() internal returns (bytes32 id, bytes32 dep, bytes32 relOp) {
        id = _registerOpen(bytes32(uint256(1)), DUE, 1 hours);
        dep = _depositB(alice, id, DUE);
        capture();
        cronOn = false;
        observe(_pendingIndex(0));
        relOp = coord.getDepositDecision(dep).releaseOpId;
        cbCursor = sys.callbackCount(); // callbacks requested so far are "lost in transit"
    }

    // ------------------------------------------------------------------ request rejection vs destination failure

    function test_requestRejectionIsRecordedAndDecisionSurvives() public {
        bytes32 id = _registerOpen(bytes32(uint256(2)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        cronOn = false;
        sys.setReject(true);
        observe(_pendingIndex(0));
        bytes32 relOp = coord.getDepositDecision(dep).releaseOpId;
        // The decision is durable even though the system refused to accept the request.
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
        assertEq(
            uint8(_op(relOp).state),
            uint8(InvoiceTypes.OpState.Queued),
            "request failed: still queued, not requested"
        );
        assertEq(_op(relOp).attempts, 1, "rejected requests count toward the bound");

        sys.setReject(false);
        vm.warp(_now() + 31);
        coord.processDue(8);
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.Requested));
        assertEq(_op(relOp).attempts, 2);
        cronOn = true;
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.Acked));
    }

    function test_backoffScheduleAndAutomaticBound() public {
        (,, bytes32 relOp) = _committedWithoutDelivery();
        uint64[6] memory expected = [uint64(30), 60, 120, 240, 480, 900];
        // Attempt 1 happened at decision time (immediate dispatch).
        assertEq(_op(relOp).attempts, 1);
        assertEq(_op(relOp).nextEligibleAt - _op(relOp).lastRequestedAt, expected[0]);
        for (uint256 i = 1; i < 6; i++) {
            vm.warp(_op(relOp).nextEligibleAt);
            coord.processDue(8);
            assertEq(_op(relOp).attempts, i + 1, "one more automated request per due slot");
            assertEq(_op(relOp).nextEligibleAt - _op(relOp).lastRequestedAt, expected[i], "backoff");
        }
        // Sixth request is the last automated one; the next due slot marks it for attention.
        vm.warp(_op(relOp).nextEligibleAt);
        coord.processDue(8);
        assertEq(_op(relOp).attempts, 6);
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.NeedsAttention));
    }

    function test_retryBeforeDueRevertsAndAnyoneMayRetryWhenDue() public {
        (,, bytes32 relOp) = _committedWithoutDelivery();
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(InvoiceCoordinator.NotDue.selector, _op(relOp).nextEligibleAt));
        coord.retryOperation(relOp);
        vm.warp(_op(relOp).nextEligibleAt);
        vm.prank(carol);
        coord.retryOperation(relOp);
        assertEq(_op(relOp).attempts, 2, "anyone can trigger a due request");
        assertEq(_op(relOp).manualAttempts, 0, "not counted against the manual budget");
    }

    function test_retryUsesIdenticalPayload() public {
        (,, bytes32 relOp) = _committedWithoutDelivery();
        bytes32 hashBefore = _op(relOp).payloadHash;
        uint256 firstCb = sys.callbackCount() - 1;
        bytes memory firstPayload = sys.callbackAt(firstCb).payload;
        vm.warp(_op(relOp).nextEligibleAt);
        coord.retryOperation(relOp);
        bytes memory secondPayload = sys.callbackAt(sys.callbackCount() - 1).payload;
        assertEq(keccak256(secondPayload), keccak256(firstPayload), "payload is immutable across retries");
        assertEq(_op(relOp).payloadHash, hashBefore);
        assertEq(keccak256(secondPayload), hashBefore);
    }

    function _exhaust(bytes32 relOp) internal {
        while (_op(relOp).state != InvoiceTypes.OpState.NeedsAttention) {
            vm.warp(_op(relOp).nextEligibleAt);
            coord.processDue(8);
        }
    }

    function test_manualRetryRulesAfterAutomaticBudget() public {
        (bytes32 id, bytes32 dep, bytes32 relOp) = _committedWithoutDelivery();
        _exhaust(relOp);

        // Strangers cannot retry once automation is exhausted.
        vm.warp(_now() + 1 hours);
        vm.prank(carol);
        vm.expectRevert(InvoiceCoordinator.NotAuthorizedToRetry.selector);
        coord.retryOperation(relOp);

        // The merchant can, within budget and the per-user interval.
        vm.prank(merchant);
        coord.retryOperation(relOp);
        assertEq(_op(relOp).manualAttempts, 1);
        assertEq(_op(relOp).attempts, 7);
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.Requested));

        // Automation returns it to NeedsAttention once the manual request is unanswered.
        vm.warp(_op(relOp).nextEligibleAt);
        coord.processDue(8);
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.NeedsAttention));

        // The depositing account can retry as well.
        vm.prank(alice);
        coord.retryOperation(relOp);
        assertEq(_op(relOp).manualAttempts, 2);

        // So can the operator. Manual budget per operation is three.
        vm.warp(_op(relOp).nextEligibleAt);
        coord.processDue(8);
        vm.prank(operator);
        coord.retryOperation(relOp);
        assertEq(_op(relOp).manualAttempts, 3);
        vm.warp(_op(relOp).nextEligibleAt);
        coord.processDue(8);
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.ManualBudgetExhausted.selector);
        coord.retryOperation(relOp);

        // The operator confirms funding was restored and re-opens the budget; payload never changes.
        bytes32 payloadHashBefore = _op(relOp).payloadHash;
        vm.prank(operator);
        coord.grantRetryBudget(relOp);
        assertEq(_op(relOp).manualAttempts, 0);
        assertEq(_op(relOp).payloadHash, payloadHashBefore);
        vm.prank(merchant);
        coord.retryOperation(relOp);
        // Deliver the request that was just made; it completes with the original decision.
        cronOn = true;
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.Acked));
    }

    function test_ackStopsFurtherRetries() public {
        bytes32 id = _registerOpen(bytes32(uint256(3)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        pumpAll();
        bytes32 relOp = coord.getDepositDecision(dep).releaseOpId;
        vm.expectRevert(InvoiceCoordinator.NotRetryable.selector);
        coord.retryOperation(relOp);
        vm.expectRevert(InvoiceCoordinator.UnknownOperation.selector);
        coord.retryOperation(keccak256("nope"));
        // Stale heap entries pass harmlessly.
        vm.warp(_now() + 2 days);
        coord.processDue(8);
        assertEq(tokB.balanceOf(recipB), DUE, "no duplicate release");
    }

    function test_duplicateDeliveryAfterSuccessDoesNotDoublePay() public {
        (bytes32 id, bytes32 dep, bytes32 relOp) = _committedWithoutDelivery();
        // Deliver the original request, and then the automated retry of the very same operation.
        uint256 first = sys.callbackCount() - 1;
        vm.warp(_op(relOp).nextEligibleAt);
        coord.retryOperation(relOp); // second request for the same op
        assertTrue(deliver(first));
        assertTrue(deliver(sys.callbackCount() - 1), "duplicate delivery is a safe re-ACK");
        assertEq(tokB.balanceOf(recipB), DUE, "paid exactly once");
        assertEq(escB.getDeposit(dep).released, DUE);
        id;
    }

    // ------------------------------------------------------------------ canonical re-emission (F09)

    function test_reemitDepositRecoversALostObservation() public {
        bytes32 id = _registerOpen(bytes32(uint256(4)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        // The original event is lost: it is never observed.
        obs[_pendingIndex(0)].consumed = true;
        assertEq(coord.getInvoice(id).winnerDepositId, bytes32(0));
        assertEq(escB.totalLiability(), DUE);

        // Anyone can re-emit the identical stored event; it moves no tokens.
        uint256 liab = escB.totalLiability();
        vm.prank(carol);
        escB.reemitDeposit(dep);
        assertEq(escB.totalLiability(), liab);
        assertEq(tokB.balanceOf(address(escB)), DUE);
        capture();
        assertEq(pendingObservations(), 1);
        pumpAll();
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
        assertEq(tokB.balanceOf(recipB), DUE);
    }

    function test_reemitIsThrottledAndIdentical() public {
        bytes32 id = _registerOpen(bytes32(uint256(5)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, 3 * USDC);
        escB.reemitDeposit(dep);
        vm.expectRevert(abi.encodeWithSelector(InvoiceEscrow.ReemitTooSoon.selector, uint64(_now() + 60)));
        escB.reemitDeposit(dep);
        vm.warp(_now() + 60);
        escB.reemitDeposit(dep);
        vm.expectRevert(InvoiceEscrow.UnknownDeposit.selector);
        escB.reemitDeposit(keccak256("nothing"));
        id;
    }

    function test_reemitAfterDecisionNeverChangesIt() public {
        bytes32 id = _registerOpen(bytes32(uint256(6)), DUE, 1 hours);
        bytes32 depA = _depositB(alice, id, DUE);
        bytes32 depB = _depositU(bob, id, DUE);
        capture();
        observe(_pendingIndex(0));
        observe(_pendingIndex(0));
        pumpAll();
        InvoiceCoordinator.DecisionView memory before_ = coord.getDepositDecision(depB);
        // Replaying the losing deposit's event (or the winner's) afterwards changes nothing.
        escU.reemitDeposit(depB);
        escB.reemitDeposit(depA);
        uint256 cb = sys.callbackCount();
        pumpAll();
        assertEq(sys.callbackCount(), cb, "no new operations from a replay");
        assertEq(uint8(coord.getDepositDecision(depB).reason), uint8(before_.reason));
        assertEq(coord.getInvoice(id).winnerDepositId, depA);
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(tokU.balanceOf(recipU), 0);
    }

    function test_reemitOperationResultRecoversALostAck() public {
        bytes32 id = _register(bytes32(uint256(7)), DUE, 1 hours, 1);
        capture();
        assertTrue(deliver(0)); // prepare applied on Base, but its ACK is never observed
        capture();
        obs[_pendingIndex(0)].consumed = true;
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Preparing));

        bytes32 prepOp = InvoiceTypes.opId(address(coord), id, BASE_ID, InvoiceTypes.OpKind.Prepare, id, 1);
        escB.reemitOperationResult(prepOp);
        vm.expectRevert();
        escB.reemitOperationResult(prepOp); // throttled
        pumpAll();
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
        vm.expectRevert(InvoiceEscrow.UnknownOperation.selector);
        escB.reemitOperationResult(keccak256("unknown op"));
    }

    function test_ackMissingAfterTransferIsRecoveredWithoutSecondTransfer() public {
        bytes32 id = _registerOpen(bytes32(uint256(8)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        cronOn = false;
        observe(_pendingIndex(0));
        // Deliver the release, then lose its ACK.
        deliverAllPending();
        capture();
        for (uint256 i = 0; i < obs.length; i++) {
            obs[i].consumed = true;
        }
        bytes32 relOp = coord.getDepositDecision(dep).releaseOpId;
        assertEq(tokB.balanceOf(recipB), DUE);
        assertTrue(uint8(_op(relOp).state) != uint8(InvoiceTypes.OpState.Acked));
        // Re-emission supplies the ACK from stored state; no tokens move again.
        escB.reemitOperationResult(relOp);
        capture();
        cronOn = true;
        pumpAll();
        assertEq(uint8(_op(relOp).state), uint8(InvoiceTypes.OpState.Acked));
        assertEq(tokB.balanceOf(recipB), DUE, "no second transfer");
        id;
    }

    // ------------------------------------------------------------------ funding / debt

    function test_coverDebtIsPermissionlessAndUsesOwnBalance() public {
        vm.deal(address(coord), 1 ether);
        sys.setDebt(0);
        vm.prank(carol);
        coord.coverDebt();
        vm.deal(address(escB), 1 ether);
        vm.prank(carol);
        escB.coverDebt();
        assertEq(coord.debt(), 0);
    }

    function test_cronRecordsItsLastWakeupForHealth() public {
        assertEq(coord.lastCronAt(), 0);
        vm.warp(_now() + 100);
        _runCron();
        assertEq(coord.lastCronAt(), _now());
    }

    function test_cronCanBeSwitchedOffAndOnByOperator() public {
        vm.prank(operator);
        coord.setCronEnabled(false);
        assertFalse(coord.cronEnabled());
        vm.prank(operator);
        vm.expectRevert(InvoiceCoordinator.NoChange.selector);
        coord.setCronEnabled(false);
        vm.prank(operator);
        coord.setCronEnabled(true);
        assertTrue(coord.cronEnabled());
        // Deadlines are still enforced by timestamp when cron is off.
        vm.prank(operator);
        coord.setCronEnabled(false);
        bytes32 id = _registerOpen(bytes32(uint256(9)), DUE, 1 hours);
        vm.warp(coord.getInvoice(id).terms.expiresAt);
        coord.expireInvoice(id);
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Expired));
    }
}
