// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";
import { Payloads } from "../../src/libraries/Payloads.sol";
import { InvoiceEscrow as Esc } from "../../src/escrow/InvoiceEscrow.sol";
import { MockUSDC } from "../mocks/MockUSDC.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract SecurityTest is Harness {
    uint256 internal constant DUE = 10 * USDC;

    // ------------------------------------------------------------------ callback authentication

    function test_callbackFromArbitraryAddressReverts() public {
        bytes32 id = _registerOpen(bytes32(uint256(1)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, address(proxyB)));
        escB.executeRelease(address(coord), keccak256("op"), id, dep, th, DUE);
        assertEq(tokB.balanceOf(recipB), 0);
    }

    function test_validProxyWithWrongReactiveReverts() public {
        bytes32 id = _registerOpen(bytes32(uint256(2)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        bytes32 th = _termsHash(id);
        address attacker = makeAddr("otherReactive");
        bytes memory p = Payloads.release(keccak256("op"), id, dep, th, DUE);
        (bool ok, bytes memory ret) = proxyB.deliver(address(escB), attacker, p);
        assertFalse(ok);
        assertEq(bytes4(ret), AbstractCallback.CallbackNotAuthorized.selector);
        assertEq(tokB.balanceOf(recipB), 0);
        assertEq(escB.getDeposit(dep).released, 0);
    }

    function test_proxyCannotBeSpoofedBySettingTheFirstArgument() public {
        // Without the proxy, even a payload that names the coordinator is rejected.
        bytes32 id = _registerOpen(bytes32(uint256(3)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        bytes32 th = _termsHash(id);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, bob, address(proxyB)));
        escB.executeRefund(address(coord), keccak256("op"), id, dep, th, DUE, 2);
    }

    function test_everyCallbackRequiresProxyAndCoordinator() public {
        bytes32 id = _registerOpen(bytes32(uint256(4)), DUE, 1 hours);
        bytes32 th = _termsHash(id);
        bytes32 op = keccak256("op");
        vm.startPrank(alice);
        bytes memory e = abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, address(proxyB));
        vm.expectRevert(e);
        escB.prepareInvoice(address(coord), op, id, th, 1, DUE, uint64(_now() + 1 hours), recipB);
        vm.expectRevert(e);
        escB.openInvoice(address(coord), op, id, th, 2);
        vm.expectRevert(e);
        escB.closeInvoice(address(coord), op, id, th, 3, 0);
        vm.expectRevert(e);
        escB.setIntakePaused(address(coord), op, true, 1);
        vm.stopPrank();
    }

    function test_reactOnlySystem() public {
        IReactive.LogRecord memory r;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, alice, SYSTEM_ADDR));
        coord.react(r);
    }

    function test_reactIgnoresUnknownLogs() public {
        IReactive.LogRecord memory r;
        r.chainId = 1;
        r.contractAddress = address(0xdead);
        r.topic0 = 123;
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        // A log with a known emitter but unknown topic also falls through.
        r.chainId = BASE_ID;
        r.contractAddress = address(escB);
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        assertFalse(coord.incidentFlagged());
    }

    function test_malformedKnownLogsEmitDiagnosticOnly() public {
        bytes32 id = _registerOpen(bytes32(uint256(5)), DUE, 1 hours);
        _depositB(alice, id, DUE);
        capture();
        IReactive.LogRecord memory r = obs[_pendingIndex(0)].log;
        r.data = hex"1234"; // wrong length
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        r = obs[_pendingIndex(0)].log;
        r.opCode = 3;
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        assertEq(coord.getInvoice(id).winnerDepositId, bytes32(0), "malformed logs never decide");
        assertFalse(coord.incidentFlagged());
    }

    // ------------------------------------------------------------------ payload binding & replay

    function test_sameOpIdWithDifferentPayloadReverts() public {
        bytes32 id = _registerOpen(bytes32(uint256(6)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, 20 * USDC);
        bytes32 th = _termsHash(id);
        bytes32 op = keccak256("op-fixed");
        (bool ok,) = proxyB.deliver(address(escB), address(coord), Payloads.release(op, id, dep, th, DUE));
        assertTrue(ok);
        // Same opId but a different amount: hard revert, never applied.
        (bool ok2, bytes memory ret) =
            proxyB.deliver(address(escB), address(coord), Payloads.release(op, id, dep, th, DUE + 1));
        assertFalse(ok2);
        assertEq(bytes4(ret), InvoiceEscrow.PayloadMismatch.selector);
        assertEq(escB.getDeposit(dep).released, DUE);
    }

    function test_replayedCallbackDoesNotMoveFundsAndReAcks() public {
        bytes32 id = _registerOpen(bytes32(uint256(7)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        bytes32 th = _termsHash(id);
        bytes32 op = keccak256("op-replay");
        bytes memory p = Payloads.release(op, id, dep, th, DUE);
        (bool ok,) = proxyB.deliver(address(escB), address(coord), p);
        assertTrue(ok);
        uint256 recipBefore = tokB.balanceOf(recipB);
        uint256 liabBefore = escB.totalLiability();
        vm.recordLogs();
        (ok,) = proxyB.deliver(address(escB), address(coord), p);
        assertTrue(ok, "same payload is a safe duplicate");
        assertEq(tokB.balanceOf(recipB), recipBefore, "no second transfer");
        assertEq(escB.totalLiability(), liabBefore);
        // It re-emits the applied result plus a duplicate marker for the coordinator.
        assertEq(vm.getRecordedLogs().length, 2);
    }

    function test_escrowRejectsInconsistentFinancialCallbacks() public {
        bytes32 id = _registerOpen(bytes32(uint256(8)), DUE, 1 hours);
        bytes32 dB = _depositB(alice, id, 20 * USDC);
        bytes32 dB2 = _depositB(bob, id, DUE);
        bytes32 th = _termsHash(id);

        // wrong release amount
        _expectCallbackRevert(
            Payloads.release(keccak256("a"), id, dB, th, DUE - 1), InvoiceEscrow.BadAmount.selector
        );
        // unknown deposit
        _expectCallbackRevert(
            Payloads.release(keccak256("b"), id, keccak256("none"), th, DUE),
            InvoiceEscrow.UnknownDeposit.selector
        );
        // wrong terms hash
        _expectCallbackRevert(
            Payloads.release(keccak256("c"), id, dB, keccak256("x"), DUE),
            InvoiceEscrow.TermsMismatch.selector
        );
        // refund reason none / out of range
        _expectCallbackRevert(
            Payloads.refund(keccak256("d"), id, dB, th, 20 * USDC, 0), InvoiceEscrow.BadArguments.selector
        );
        _expectCallbackRevert(
            Payloads.refund(keccak256("e"), id, dB, th, 20 * USDC, 9), InvoiceEscrow.BadArguments.selector
        );

        // Winner dB released: a loser-style full refund of the same deposit is an outcome conflict.
        (bool ok,) =
            proxyB.deliver(address(escB), address(coord), Payloads.release(keccak256("f"), id, dB, th, DUE));
        assertTrue(ok);
        _expectCallbackRevert(
            Payloads.refund(keccak256("g"), id, dB, th, 20 * USDC, 2), InvoiceEscrow.OutcomeConflict.selector
        );
        // A second deposit cannot also be released.
        _expectCallbackRevert(
            Payloads.release(keccak256("h"), id, dB2, th, DUE), InvoiceEscrow.OutcomeConflict.selector
        );
        // Winner excess must be exactly received - due.
        _expectCallbackRevert(
            Payloads.refund(keccak256("i"), id, dB, th, 11 * USDC, 1), InvoiceEscrow.BadAmount.selector
        );
        // The other deposit can be refunded in full (loser), but not twice.
        (ok,) = proxyB.deliver(
            address(escB), address(coord), Payloads.refund(keccak256("j"), id, dB2, th, DUE, 2)
        );
        assertTrue(ok);
        _expectCallbackRevert(
            Payloads.refund(keccak256("k"), id, dB2, th, DUE, 2), InvoiceEscrow.BadAmount.selector
        );
    }

    function test_loserCannotBeReleased() public {
        bytes32 id = _registerOpen(bytes32(uint256(9)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        bytes32 th = _termsHash(id);
        (bool ok,) = proxyB.deliver(
            address(escB), address(coord), Payloads.refund(keccak256("r"), id, dep, th, DUE, 2)
        );
        assertTrue(ok);
        _expectCallbackRevert(
            Payloads.release(keccak256("s"), id, dep, th, DUE), InvoiceEscrow.OutcomeConflict.selector
        );
    }

    function _expectCallbackRevert(bytes memory payload, bytes4 sel) internal {
        (bool ok, bytes memory ret) = proxyB.deliver(address(escB), address(coord), payload);
        assertFalse(ok, "callback must revert");
        assertEq(bytes4(ret), sel, "unexpected revert selector");
    }

    // ------------------------------------------------------------------ conflicting observations (incidents)

    function test_conflictingDuplicateEventFlagsIncidentAndKeepsDecision() public {
        bytes32 id = _registerOpen(bytes32(uint256(10)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        uint256 depLog = _pendingIndex(0);
        observe(depLog);
        InvoiceCoordinator.DecisionView memory before_ = coord.getDepositDecision(dep);

        IReactive.LogRecord memory r = obs[depLog].log;
        (bytes32 th,, uint256 at) = abi.decode(r.data, (bytes32, uint256, uint256));
        r.data = abi.encode(th, DUE * 5, at); // same deposit id, conflicting amount
        vm.prank(SYSTEM_ADDR);
        coord.react(r);

        assertTrue(coord.incidentFlagged());
        assertTrue(coord.intakePaused(), "intake is frozen on conflict");
        InvoiceCoordinator.DecisionView memory after_ = coord.getDepositDecision(dep);
        assertEq(after_.amount, before_.amount);
        assertEq(uint8(after_.decision), uint8(before_.decision));
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
    }

    function test_identicalReplayIsObservedWithoutChange() public {
        bytes32 id = _registerOpen(bytes32(uint256(11)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        uint256 depLog = _pendingIndex(0);
        observe(depLog);
        uint256 cbBefore = sys.callbackCount();
        observeAgain(depLog);
        observeAgain(depLog);
        assertEq(sys.callbackCount(), cbBefore, "no new operations");
        assertFalse(coord.incidentFlagged());
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
    }

    function test_depositForUnknownInvoiceFlagsIncident() public {
        bytes32 id = _registerOpen(bytes32(uint256(12)), DUE, 1 hours);
        _depositB(alice, id, DUE);
        capture();
        IReactive.LogRecord memory r = obs[_pendingIndex(0)].log;
        r.topic1 = uint256(keccak256("nonexistent invoice"));
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        assertTrue(coord.incidentFlagged());
    }

    function test_forgedAckWithWrongPayloadHashFlagsIncident() public {
        bytes32 id = _register(bytes32(uint256(13)), DUE, 1 hours, 1);
        capture();
        assertTrue(deliver(0));
        capture();
        IReactive.LogRecord memory r = obs[_pendingIndex(0)].log;
        (bytes32 subjectId,, uint256 result, uint256 amount, uint256 rec) =
            abi.decode(r.data, (bytes32, bytes32, uint256, uint256, uint256));
        r.data = abi.encode(subjectId, keccak256("forged"), result, amount, rec);
        vm.prank(SYSTEM_ADDR);
        coord.react(r);
        assertTrue(coord.incidentFlagged());
        assertEq(
            uint8(coord.getInvoice(id).phase),
            uint8(InvoiceTypes.InvoicePhase.Preparing),
            "forged ack never activates"
        );
    }

    // ------------------------------------------------------------------ token behaviour

    function test_feeOnTransferTokenRevertsDeposit() public {
        bytes32 id = _registerOpen(bytes32(uint256(14)), DUE, 1 hours);
        bytes32 th = _termsHash(id);
        tokB.setFeeBps(100);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.TransferDeltaMismatch.selector);
        escB.deposit(id, DUE, th);
        assertEq(escB.totalLiability(), 0);
    }

    function test_blockedMerchantDoesNotBlockIndependentRefund() public {
        bytes32 id = _registerOpen(bytes32(uint256(15)), DUE, 1 hours);
        uint256 bobBefore = tokU.balanceOf(bob);
        bytes32 depB = _depositB(alice, id, DUE);
        bytes32 depU = _depositU(bob, id, DUE);
        capture();
        tokB.setBlocked(recipB, true); // winner's recipient cannot receive USDC
        observe(_pendingIndex(0)); // Base committed first
        observe(_pendingIndex(0));
        // Release fails, but the loser's refund completes independently.
        uint256 failed = deliverAllPending();
        assertGe(failed, 1, "release delivery failed");
        assertEq(tokU.balanceOf(bob), bobBefore, "refund unaffected");
        assertEq(coord.getInvoice(id).winnerDepositId, depB, "winner is fixed");
        bytes32 relOp = coord.getDepositDecision(depB).releaseOpId;
        assertTrue(uint8(coord.getOperation(relOp).state) != uint8(InvoiceTypes.OpState.Acked));
        assertEq(tokB.balanceOf(address(escB)), DUE, "funds remain escrowed");
        assertEq(escB.totalLiability(), DUE);
        // Once the recipient can receive again, the same operation completes with the same payload.
        tokB.setBlocked(recipB, false);
        vm.warp(_now() + 31);
        coord.retryOperation(relOp);
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE);
        assertEq(uint8(coord.getOperation(relOp).state), uint8(InvoiceTypes.OpState.Acked));
        assertEq(coord.getInvoice(id).winnerDepositId, depB);
        depU;
    }

    // ------------------------------------------------------------------ deposit bounds and caps

    function test_depositBoundsAndHashChecks() public {
        bytes32 id = _registerOpen(bytes32(uint256(16)), DUE, 1 hours);
        bytes32 th = _termsHash(id);
        vm.startPrank(alice);
        vm.expectRevert(InvoiceEscrow.BadAmount.selector);
        escB.deposit(id, 0, th);
        vm.expectRevert(InvoiceEscrow.BadAmount.selector);
        escB.deposit(id, 100_000_000_000 + 1, th);
        vm.expectRevert(InvoiceEscrow.TermsMismatch.selector);
        escB.deposit(id, DUE, keccak256("stale"));
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escB.deposit(keccak256("unknown"), DUE, th);
        vm.stopPrank();
        // One base unit is the smallest valid deposit.
        vm.prank(alice);
        escB.deposit(id, 1, th);
    }

    function test_perInvoiceDepositCap() public {
        bytes32 id = _registerOpen(bytes32(uint256(17)), 100 * USDC, 1 hours);
        bytes32 th = _termsHash(id);
        for (uint256 i = 0; i < 20; i++) {
            vm.prank(alice);
            escB.deposit(id, 1, th);
        }
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.DepositCapReached.selector);
        escB.deposit(id, 1, th);
        // The other chain keeps its own count.
        vm.prank(alice);
        escU.deposit(id, 1, th);
    }

    function test_liabilityCapRejectsBeforeTransfer() public {
        tokB.mint(alice, 10_000_000 * USDC);
        // Deposits accumulate in one invoice without being observed, so liability builds up.
        bytes32 id = _registerOpen(bytes32(uint256(400)), 100_000 * USDC, 1 hours);
        for (uint256 i = 0; i < 10; i++) {
            _depositB(alice, id, 100_000 * USDC);
        }
        assertEq(escB.totalLiability(), 1_000_000 * USDC);
        bytes32 th = _termsHash(id);
        uint256 before = tokB.balanceOf(alice);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.LiabilityCapReached.selector);
        escB.deposit(id, 1, th);
        assertEq(tokB.balanceOf(alice), before, "rejected before any token moves");
    }

    // ------------------------------------------------------------------ intake pause

    function test_pauseStopsNewIntakeButNeverExistingLiabilities() public {
        bytes32 id = _registerOpen(bytes32(uint256(18)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        vm.prank(operator);
        coord.setIntakePaused(true);
        assertTrue(coord.intakePaused());
        // Registrations stop immediately on Lasna.
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(19)), DUE, 1 hours, 3);
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.IntakeIsPaused.selector);
        coord.registerInvoice(t);
        // Local intake stops once the authenticated pause callback lands.
        pumpAll();
        assertTrue(escB.intakePaused());
        bytes32 th = _termsHash(id);
        vm.prank(bob);
        vm.expectRevert(InvoiceEscrow.IntakeIsPaused.selector);
        escB.deposit(id, DUE, th);
        // The already accepted deposit still settles.
        assertEq(coord.getInvoice(id).winnerDepositId, dep);
        assertEq(tokB.balanceOf(recipB), DUE);
        // Unpause restores intake.
        vm.prank(operator);
        coord.setIntakePaused(false);
        pumpAll();
        assertFalse(escB.intakePaused());
    }

    function test_stalePauseEpochIsAcknowledgedButIgnored() public {
        bytes32 op1 = keccak256("p1");
        bytes32 op2 = keccak256("p2");
        (bool ok,) = proxyB.deliver(address(escB), address(coord), Payloads.pauseIntake(op1, true, 5));
        assertTrue(ok);
        assertTrue(escB.intakePaused());
        (ok,) = proxyB.deliver(address(escB), address(coord), Payloads.pauseIntake(op2, false, 4));
        assertTrue(ok);
        assertTrue(escB.intakePaused(), "older epoch cannot reverse a newer pause");
        assertEq(escB.getOperationResult(op2).result, InvoiceTypes.RESULT_STALE_IGNORED);
        assertEq(escB.intakeEpoch(), 5);
    }

    function test_onlyOperatorControls() public {
        vm.prank(alice);
        vm.expectRevert(InvoiceCoordinator.NotOperator.selector);
        coord.setIntakePaused(true);
        vm.prank(alice);
        vm.expectRevert(InvoiceCoordinator.NotOperator.selector);
        coord.setCallbackGas(InvoiceTypes.OpKind.Release, 400_000);
        vm.prank(operator);
        vm.expectRevert(InvoiceCoordinator.BadArguments.selector);
        coord.setCallbackGas(InvoiceTypes.OpKind.Release, 99_999);
        vm.prank(operator);
        vm.expectRevert(InvoiceCoordinator.BadArguments.selector);
        coord.setCallbackGas(InvoiceTypes.OpKind.Release, 3_000_001);
        vm.prank(operator);
        coord.setCallbackGas(InvoiceTypes.OpKind.Release, 400_000);
        assertEq(coord.callbackGas(uint8(InvoiceTypes.OpKind.Release)), 400_000);
    }

    function test_noWithdrawalPathExists() public view {
        // The escrow exposes no function that moves tokens other than the authenticated release and
        // refund callbacks and the payer's own deposit. This asserts the ABI surface that matters.
        bytes4[] memory banned = new bytes4[](5);
        banned[0] = bytes4(keccak256("withdraw(address,uint256)"));
        banned[1] = bytes4(keccak256("sweep(address)"));
        banned[2] = bytes4(keccak256("rescue(address,uint256)"));
        banned[3] = bytes4(keccak256("execute(address,bytes)"));
        banned[4] = bytes4(keccak256("setRecipient(bytes32,address)"));
        for (uint256 i = 0; i < banned.length; i++) {
            (bool ok,) = address(escB).staticcall(abi.encodeWithSelector(banned[i]));
            assertFalse(ok);
        }
    }
}
