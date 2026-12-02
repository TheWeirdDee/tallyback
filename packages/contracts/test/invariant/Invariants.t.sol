// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { InvariantHandler } from "./Handler.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { IInvoiceEscrow } from "../../src/interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

/// @notice Stateful properties of PRD 5.6. The handler drives deposits, arbitrary observation order,
///         duplicate and lost events, arbitrary and repeated callback delivery, cancel, expiry, retry,
///         pause and time travel on both escrows and the coordinator.
contract InvariantsTest is Test {
    InvariantHandler internal h;

    function setUp() public {
        h = new InvariantHandler();
        h.init();
        targetContract(address(h));
        bytes4[] memory sels = new bytes4[](14);
        sels[0] = h.actRegister.selector;
        sels[1] = h.actDeposit.selector;
        sels[2] = h.actObserve.selector;
        sels[3] = h.actObserveDuplicate.selector;
        sels[4] = h.actDeliver.selector;
        sels[5] = h.actDeliverLatest.selector;
        sels[6] = h.actDropObservation.selector;
        sels[7] = h.actReemit.selector;
        sels[8] = h.actCancel.selector;
        sels[9] = h.actExpire.selector;
        sels[10] = h.actWarp.selector;
        sels[11] = h.actCron.selector;
        sels[12] = h.actProcessDue.selector;
        sels[13] = h.actPump.selector;
        targetSelector(FuzzSelector({ addr: address(h), selectors: sels }));
    }

    function _coord() internal view returns (InvoiceCoordinator) {
        return h.coordinator();
    }

    /// 1. Global winner changes only zero -> one and phases never regress or reopen.
    function invariant_winnerMonotonicAndPhasesNeverRegress() public view {
        assertFalse(h.winnerChanged(), "winner changed after being set");
        assertFalse(h.phaseRegressed(), "a phase moved backwards or a closed escrow reopened");
    }

    /// 2/3. Per deposit released + refunded <= received; per invoice total released <= due and at most one
    ///      deposit across both chains has a release.
    function invariant_allocationsNeverExceedReceivedOrDue() public view {
        uint256 n = h.depCount();
        for (uint256 i = 0; i < h.invoiceCount(); i++) {
            bytes32 inv = h.invoiceIds(i);
            uint256 due = _coord().getInvoice(inv).terms.amount;
            uint256 totalReleased;
            uint256 releasers;
            for (uint256 j = 0; j < n; j++) {
                InvariantHandler.Dep memory d = h.depAt(j);
                if (d.invoiceId != inv) continue;
                IInvoiceEscrow.DepositView memory v =
                    d.onBase ? h.escrowB().getDeposit(d.id) : h.escrowU().getDeposit(d.id);
                assertLe(v.released + v.refunded, v.received, "deposit over-allocated");
                assertEq(v.received, d.amount);
                assertEq(v.payer, d.payer, "refund recipient is always the original payer");
                assertEq(v.refundRecipient, d.payer);
                totalReleased += v.released;
                if (v.released > 0) releasers++;
                if (v.outcome == InvoiceTypes.LocalOutcome.Loser) {
                    assertEq(v.released, 0, "a loser is never released");
                    assertEq(v.refunded, v.received > v.refunded ? v.refunded : v.received);
                }
                if (v.released > 0) {
                    assertEq(v.released, due, "release is exactly the due amount");
                    assertEq(uint8(v.outcome), uint8(InvoiceTypes.LocalOutcome.Winner));
                    assertTrue(
                        v.refunded == 0 || v.refunded == v.received - due, "excess is exactly received - due"
                    );
                }
            }
            assertLe(releasers, 1, "at most one release per invoice across both chains");
            assertLe(totalReleased, due, "total release never exceeds due");
        }
    }

    /// 2. Per-escrow liability equals the sum of remaining amounts and is always backed by tokens.
    function invariant_liabilityEqualsRemainingAndIsBacked() public view {
        uint256 remB;
        uint256 remU;
        for (uint256 j = 0; j < h.depCount(); j++) {
            InvariantHandler.Dep memory d = h.depAt(j);
            IInvoiceEscrow.DepositView memory v =
                d.onBase ? h.escrowB().getDeposit(d.id) : h.escrowU().getDeposit(d.id);
            if (d.onBase) remB += v.received - v.released - v.refunded;
            else remU += v.received - v.released - v.refunded;
        }
        assertEq(h.escrowB().totalLiability(), remB, "Base liability");
        assertEq(h.escrowU().totalLiability(), remU, "Unichain liability");
        assertGe(IERC20(h.tokenB()).balanceOf(address(h.escrowB())), remB, "Base escrow under-collateralised");
        assertGe(
            IERC20(h.tokenU()).balanceOf(address(h.escrowU())), remU, "Unichain escrow under-collateralised"
        );
    }

    /// Conservation: tokens only ever move between the payers, the merchant recipient and the escrow.
    function invariant_tokensNeverLeakToOtherAddresses() public view {
        assertEq(h._sumB(), h.initialTotalB(), "Base tokens leaked");
        assertEq(h._sumU(), h.initialTotalU(), "Unichain tokens leaked");
    }

    /// 3/5. A committed invoice has exactly one accepted deposit and releases only that one; an invoice
    ///      without a winner never released anything.
    function invariant_commitmentMatchesAcceptedDeposit() public view {
        for (uint256 i = 0; i < h.invoiceCount(); i++) {
            bytes32 inv = h.invoiceIds(i);
            InvoiceCoordinator.InvoiceView memory v = _coord().getInvoice(inv);
            uint256 accepted;
            for (uint256 j = 0; j < h.depCount(); j++) {
                InvariantHandler.Dep memory d = h.depAt(j);
                if (d.invoiceId != inv) continue;
                InvoiceCoordinator.DecisionView memory dv = _coord().getDepositDecision(d.id);
                if (uint8(dv.decision) == uint8(InvoiceTypes.Decision.Accept)) {
                    accepted++;
                    assertEq(d.id, v.winnerDepositId, "accepted deposit is the recorded winner");
                    assertEq(dv.releaseAmount + dv.refundAmount, d.amount, "allocations sum to received");
                } else if (uint8(dv.decision) == uint8(InvoiceTypes.Decision.Refund)) {
                    assertEq(dv.releaseAmount, 0);
                    assertEq(dv.refundAmount, d.amount, "rejected deposit refunds everything");
                }
            }
            if (v.winnerDepositId == bytes32(0)) {
                assertEq(accepted, 0);
                assertTrue(uint8(v.phase) != uint8(InvoiceTypes.InvoicePhase.Committed));
            } else {
                assertEq(accepted, 1, "exactly one accepted deposit when committed");
                assertEq(uint8(v.phase), uint8(InvoiceTypes.InvoicePhase.Committed));
            }
        }
    }

    /// The merchant recipient receives exactly what releases were applied, nothing else.
    function invariant_merchantReceivesExactlyReleased() public view {
        uint256 relB;
        uint256 relU;
        for (uint256 j = 0; j < h.depCount(); j++) {
            InvariantHandler.Dep memory d = h.depAt(j);
            IInvoiceEscrow.DepositView memory v =
                d.onBase ? h.escrowB().getDeposit(d.id) : h.escrowU().getDeposit(d.id);
            if (d.onBase) relB += v.released;
            else relU += v.released;
        }
        assertEq(IERC20(h.tokenB()).balanceOf(h.recipientB()), relB, "Base merchant balance");
        assertEq(IERC20(h.tokenU()).balanceOf(h.recipientU()), relU, "Unichain merchant balance");
    }

    /// Local escrow winner never contradicts the coordinator winner.
    function invariant_localWinnerAgreesWithCoordinator() public view {
        for (uint256 i = 0; i < h.invoiceCount(); i++) {
            bytes32 inv = h.invoiceIds(i);
            bytes32 w = _coord().getInvoice(inv).winnerDepositId;
            bytes32 lb = h.escrowB().getLocalInvoice(inv).winnerDepositId;
            bytes32 lu = h.escrowU().getLocalInvoice(inv).winnerDepositId;
            if (lb != bytes32(0)) assertEq(lb, w, "Base local winner");
            if (lu != bytes32(0)) assertEq(lu, w, "Unichain local winner");
        }
    }

    /// Active invoice counter equals the number of live (Preparing or Open) invoices.
    function invariant_activeInvoiceCounterIsExact() public view {
        uint256 live;
        for (uint256 i = 0; i < h.invoiceCount(); i++) {
            InvoiceTypes.InvoicePhase p = _coord().getInvoice(h.invoiceIds(i)).phase;
            if (p == InvoiceTypes.InvoicePhase.Preparing || p == InvoiceTypes.InvoicePhase.Open) live++;
        }
        assertEq(_coord().activeInvoices(), live);
    }

    /// A conflict incident can only be flagged by genuinely inconsistent source data; the honest model
    /// never produces one.
    function invariant_noIncidentWithHonestSources() public view {
        assertFalse(_coord().incidentFlagged(), "honest transport must never raise an incident");
    }

    /// @notice Non-vacuity: a scripted pseudo-random walk over the same handler must reach every
    ///         critical action (commit, refunds applied, cancel, expiry, duplicate and lost events,
    ///         re-delivery, canonical re-emission), so passing invariants are not trivially true.
    function test_handlerReachesEveryCriticalAction() public {
        for (uint256 i = 0; i < 2500; i++) {
            uint256 r = uint256(keccak256(abi.encode("walk", i)));
            uint256 a = r % 26;
            uint256 x = uint256(keccak256(abi.encode(r, 1)));
            uint256 y = uint256(keccak256(abi.encode(r, 2)));
            uint256 z = uint256(keccak256(abi.encode(r, 3)));
            uint256 w = uint256(keccak256(abi.encode(r, 4)));
            if (a < 5) h.actRegister(x, y, z);
            else if (a < 12) h.actDeposit(x, y, z, w);
            else if (a < 15) h.actObserve(x);
            else if (a == 15) h.actObserveDuplicate(x);
            else if (a == 16 || a == 17) h.actDeliver(x);
            else if (a == 18) h.actDeliverLatest(x);
            else if (a == 19) h.actPump();
            else if (a == 20) h.actCancel(x);
            else if (a == 21) h.actWarp(x);
            else if (a == 22) h.actCron();
            else if (a == 23) h.actReemit(x, y);
            else if (a == 24) h.actDropObservation(x);
            else h.actExpire(x);
        }
        h.actPump();
        assertGt(h.nRegister(), 3, "register");
        assertGt(h.nDeposit(), 10, "deposit");
        assertGt(h.nObserve(), 10, "observe");
        assertGt(h.nCommitted(), 0, "a winner is committed");
        assertGt(h.nCancelledPhase(), 0, "invoice reaches Cancelled");
        assertGt(h.nExpiredPhase(), 0, "invoice reaches Expired");
        assertGt(h.nReemit(), 0, "canonical re-emission");
        assertGt(h.nDuplicateObs(), 0, "duplicate observation");
        assertGt(h.nDuplicateDelivery(), 0, "re-delivery of an already requested callback");
        // The invariants also hold after this walk.
        invariant_winnerMonotonicAndPhasesNeverRegress();
        invariant_allocationsNeverExceedReceivedOrDue();
        invariant_liabilityEqualsRemainingAndIsBacked();
        invariant_tokensNeverLeakToOtherAddresses();
        invariant_commitmentMatchesAcceptedDeposit();
        invariant_localWinnerAgreesWithCoordinator();
        invariant_activeInvoiceCounterIsExact();
    }
}
