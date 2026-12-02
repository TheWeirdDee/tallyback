// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { IInvoiceEscrow } from "../../src/interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

contract SettlementTest is Harness {
    uint256 internal constant DUE = 10 * USDC;

    function _decision(bytes32 depId) internal view returns (InvoiceCoordinator.DecisionView memory) {
        return coord.getDepositDecision(depId);
    }

    function _opState(bytes32 opId) internal view returns (InvoiceTypes.OpState) {
        return coord.getOperation(opId).state;
    }

    // ---------------------------------------------------------------- single chain (F04)

    function test_normalPaymentOnBase() public {
        bytes32 id = _registerOpen(bytes32(uint256(1)), DUE, 1 hours);
        uint256 aliceBefore = tokB.balanceOf(alice);
        bytes32 dep = _depositB(alice, id, DUE);
        assertEq(tokB.balanceOf(address(escB)), DUE);
        assertEq(escB.totalLiability(), DUE);
        pumpAll();

        InvoiceCoordinator.DecisionView memory d = _decision(dep);
        assertEq(uint8(d.decision), uint8(InvoiceTypes.Decision.Accept));
        assertEq(uint8(d.reason), uint8(InvoiceTypes.Reason.Winner));
        assertEq(d.releaseAmount, DUE);
        assertEq(d.refundAmount, 0);
        assertEq(d.originChainId, BASE_ID);

        assertEq(tokB.balanceOf(recipB), DUE, "merchant receives exactly the due amount once");
        assertEq(tokB.balanceOf(alice), aliceBefore - DUE);
        assertEq(tokB.balanceOf(address(escB)), 0);
        assertEq(escB.totalLiability(), 0);
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Committed));
        assertEq(_opState(d.releaseOpId) == InvoiceTypes.OpState.Acked, true, "release acked");
        // Both escrows are closed afterwards.
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
        assertEq(uint8(escU.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
    }

    function test_normalPaymentOnUnichain() public {
        bytes32 id = _registerOpen(bytes32(uint256(2)), DUE, 1 hours);
        bytes32 dep = _depositU(bob, id, DUE);
        pumpAll();
        assertEq(tokU.balanceOf(recipU), DUE);
        assertEq(tokB.balanceOf(recipB), 0);
        assertEq(tokU.balanceOf(address(escU)), 0);
        InvoiceCoordinator.DecisionView memory d = _decision(dep);
        assertEq(d.originChainId, UNI_ID);
        assertEq(coord.getInvoice(id).acceptedChainId, UNI_ID);
    }

    // ---------------------------------------------------------------- race (F05): both chains accept first

    function _race(bool baseObservedFirst) internal returns (bytes32 id, bytes32 depB, bytes32 depU) {
        id = _registerOpen(bytes32(uint256(3)), DUE, 1 hours);
        depB = _depositB(alice, id, DUE);
        depU = _depositU(bob, id, DUE);
        // Both escrows accepted a deposit before either was observed or resolved.
        assertEq(tokB.balanceOf(address(escB)), DUE);
        assertEq(tokU.balanceOf(address(escU)), DUE);
        capture();
        assertEq(pendingObservations(), 2);
        // Observation order is chosen by the test: it models the order committed on Lasna.
        uint256 first = baseObservedFirst ? _pendingIndex(0) : _pendingIndex(1);
        observe(first);
        pumpAll();
    }

    function test_raceBaseCommittedFirst() public {
        uint256 bobBefore = tokU.balanceOf(bob);
        (bytes32 id, bytes32 depB, bytes32 depU) = _race(true);
        assertEq(coord.getInvoice(id).winnerDepositId, depB);
        assertEq(tokB.balanceOf(recipB), DUE, "winner paid on Base");
        assertEq(tokU.balanceOf(recipU), 0, "no payout on Unichain");
        assertEq(tokU.balanceOf(bob), bobBefore, "loser fully refunded on its own chain");
        assertEq(tokU.balanceOf(address(escU)), 0);
        assertEq(uint8(_decision(depU).reason), uint8(InvoiceTypes.Reason.Duplicate));
        assertEq(uint8(_decision(depB).decision), uint8(InvoiceTypes.Decision.Accept));
        assertEq(escB.totalLiability() + escU.totalLiability(), 0);
    }

    function test_raceUnichainCommittedFirst() public {
        uint256 aliceBefore = tokB.balanceOf(alice);
        (bytes32 id, bytes32 depB, bytes32 depU) = _race(false);
        assertEq(coord.getInvoice(id).winnerDepositId, depU);
        assertEq(tokU.balanceOf(recipU), DUE, "winner paid on Unichain");
        assertEq(tokB.balanceOf(recipB), 0);
        assertEq(tokB.balanceOf(alice), aliceBefore, "loser fully refunded on Base");
        assertEq(uint8(_decision(depB).reason), uint8(InvoiceTypes.Reason.Duplicate));
    }

    function test_raceDeliveryOrderDoesNotMatter() public {
        bytes32 id = _registerOpen(bytes32(uint256(4)), DUE, 1 hours);
        bytes32 depB = _depositB(alice, id, DUE);
        bytes32 depU = _depositU(bob, id, DUE);
        capture();
        cronOn = false;
        observe(_pendingIndex(0));
        observe(_pendingIndex(0));
        // Callbacks: [release B (immediate), refund U (immediate)] ; deliver in reverse order.
        uint256 n = sys.callbackCount();
        for (uint256 i = n; i > 0; i--) {
            if (i - 1 >= 4) deliver(i - 1);
        }
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(tokU.balanceOf(address(escU)), 0);
        cbCursor = n;
        cronOn = true;
        pumpAll();
        assertEq(coord.getInvoice(id).winnerDepositId, depB);
        assertEq(uint8(_decision(depU).reason), uint8(InvoiceTypes.Reason.Duplicate));
    }

    function test_sameChainRepeatPayerIsDuplicate() public {
        bytes32 id = _registerOpen(bytes32(uint256(5)), DUE, 1 hours);
        bytes32 d1 = _depositB(alice, id, DUE);
        bytes32 d2 = _depositB(alice, id, DUE);
        assertTrue(d1 != d2);
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE, "single release even on the same chain");
        assertEq(coord.getInvoice(id).winnerDepositId, d1);
        assertEq(uint8(_decision(d2).reason), uint8(InvoiceTypes.Reason.Duplicate));
        assertEq(tokB.balanceOf(address(escB)), 0);
    }

    // ---------------------------------------------------------------- partial / excess (F06)

    function test_partialIsReturnedAndInvoiceStaysOpen() public {
        bytes32 id = _registerOpen(bytes32(uint256(6)), DUE, 1 hours);
        uint256 aliceBefore = tokB.balanceOf(alice);
        bytes32 dep = _depositB(alice, id, 4 * USDC);
        pumpAll();
        assertEq(uint8(_decision(dep).reason), uint8(InvoiceTypes.Reason.Underpaid));
        assertEq(tokB.balanceOf(alice), aliceBefore, "partial returned in full");
        assertEq(tokB.balanceOf(recipB), 0);
        assertEq(
            uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open), "invoice still open"
        );
        assertEq(coord.getInvoice(id).winnerDepositId, bytes32(0));
        // Next exact deposit settles. Partials are never combined.
        bytes32 dep2 = _depositU(bob, id, DUE);
        pumpAll();
        assertEq(coord.getInvoice(id).winnerDepositId, dep2);
        assertEq(tokU.balanceOf(recipU), DUE);
    }

    function test_twoPartialsAreNeverCombined() public {
        bytes32 id = _registerOpen(bytes32(uint256(7)), DUE, 1 hours);
        _depositB(alice, id, 6 * USDC);
        _depositU(bob, id, 6 * USDC);
        pumpAll();
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
        assertEq(tokB.balanceOf(recipB) + tokU.balanceOf(recipU), 0);
        assertEq(tokB.balanceOf(address(escB)) + tokU.balanceOf(address(escU)), 0);
    }

    function test_oneBaseUnitUnderIsPartial() public {
        bytes32 id = _registerOpen(bytes32(uint256(8)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE - 1);
        pumpAll();
        assertEq(uint8(_decision(dep).reason), uint8(InvoiceTypes.Reason.Underpaid));
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
    }

    function test_winnerExcessIsReturnedSeparately() public {
        bytes32 id = _registerOpen(bytes32(uint256(9)), DUE, 1 hours);
        uint256 aliceBefore = tokB.balanceOf(alice);
        bytes32 dep = _depositB(alice, id, 25 * USDC);
        pumpAll();
        InvoiceCoordinator.DecisionView memory d = _decision(dep);
        assertEq(d.releaseAmount, DUE);
        assertEq(d.refundAmount, 15 * USDC);
        assertTrue(d.releaseOpId != d.refundOpId && d.refundOpId != bytes32(0));
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(tokB.balanceOf(alice), aliceBefore - DUE, "only the due amount left the payer");
        assertEq(tokB.balanceOf(address(escB)), 0);
        IInvoiceEscrow.DepositView memory ev = escB.getDeposit(dep);
        assertEq(ev.released, DUE);
        assertEq(ev.refunded, 15 * USDC);
        assertEq(uint8(ev.outcome), uint8(InvoiceTypes.LocalOutcome.Winner));
        assertEq(_opState(d.refundOpId) == InvoiceTypes.OpState.Acked, true);
    }

    function test_winnerExcessRefundBeforeReleaseIsAllowed() public {
        bytes32 id = _registerOpen(bytes32(uint256(10)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, 25 * USDC);
        capture();
        cronOn = false;
        uint256 base = sys.callbackCount();
        observe(_pendingIndex(0));
        // release then refund requested; deliver refund first.
        assertEq(sys.callbackCount(), base + 2);
        assertTrue(deliver(base + 1));
        assertTrue(deliver(base));
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(escB.getDeposit(dep).refunded, 15 * USDC);
        cbCursor = sys.callbackCount();
        cronOn = true;
        pumpAll();
        assertEq(tokB.balanceOf(address(escB)), 0);
    }

    function test_losingOverpayIsRefundedFully() public {
        bytes32 id = _registerOpen(bytes32(uint256(11)), DUE, 1 hours);
        uint256 bobBefore = tokU.balanceOf(bob);
        bytes32 depB = _depositB(alice, id, DUE);
        bytes32 depU = _depositU(bob, id, 30 * USDC);
        capture();
        observe(_pendingIndex(0)); // Base committed first
        pumpAll();
        assertEq(coord.getInvoice(id).winnerDepositId, depB);
        InvoiceCoordinator.DecisionView memory d = _decision(depU);
        assertEq(uint8(d.reason), uint8(InvoiceTypes.Reason.Duplicate));
        assertEq(d.refundAmount, 30 * USDC);
        assertEq(tokU.balanceOf(bob), bobBefore, "no fee, no principal deduction");
    }

    function test_lateAdditionalDepositAfterSettlementIsRefunded() public {
        bytes32 id = _registerOpen(bytes32(uint256(12)), DUE, 1 hours);
        _depositB(alice, id, DUE);
        // A second payer deposits on Unichain before the CLOSE lands there.
        bytes32 late = _depositU(bob, id, DUE);
        capture();
        observe(_pendingIndex(0));
        observe(_pendingIndex(0));
        pumpAll();
        assertEq(uint8(_decision(late).reason), uint8(InvoiceTypes.Reason.Duplicate));
        assertEq(tokU.balanceOf(address(escU)), 0);
        assertEq(tokB.balanceOf(recipB), DUE);
        // After CLOSE reaches Unichain, new deposits are rejected before any token moves.
        bytes32 th = _termsHash(id);
        uint256 carolBefore = tokU.balanceOf(carol);
        vm.prank(carol);
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escU.deposit(id, DUE, th);
        assertEq(tokU.balanceOf(carol), carolBefore);
    }

    // ---------------------------------------------------------------- liabilities & views

    function test_directTokenTransferCreatesNoLiabilityAndIsNotSwept() public {
        bytes32 id = _registerOpen(bytes32(uint256(13)), DUE, 1 hours);
        vm.prank(alice);
        tokB.transfer(address(escB), 3 * USDC);
        assertEq(escB.totalLiability(), 0, "direct transfers are not recognised");
        _depositB(bob, id, DUE);
        pumpAll();
        assertEq(tokB.balanceOf(address(escB)), 3 * USDC, "no sweep of unrecognised funds");
        assertEq(escB.totalLiability(), 0);
    }

    function test_liabilityEqualsRemainingAcrossDeposits() public {
        bytes32 id = _registerOpen(bytes32(uint256(14)), DUE, 1 hours);
        _depositB(alice, id, 3 * USDC);
        _depositB(bob, id, 4 * USDC);
        assertEq(escB.totalLiability(), 7 * USDC);
        pumpAll();
        assertEq(escB.totalLiability(), 0);
    }
}
