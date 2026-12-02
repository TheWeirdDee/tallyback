// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { WorkQueue } from "../../src/libraries/WorkQueue.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";
import { Payloads } from "../../src/libraries/Payloads.sol";

contract QueueHarness {
    using WorkQueue for WorkQueue.Heap;

    WorkQueue.Heap internal h;

    function push(uint64 k, bytes32 id) external {
        h.push(k, id);
    }

    function pop() external returns (uint64, bytes32) {
        return h.pop();
    }

    function length() external view returns (uint256) {
        return h.length();
    }

    function peek() external view returns (uint64, bytes32) {
        return h.peek();
    }
}

contract WorkQueueFuzzTest is Harness {
    function testFuzz_heapPopsInSortedOrder(uint64[] memory keys) public {
        vm.assume(keys.length > 0 && keys.length <= 64);
        QueueHarness q = new QueueHarness();
        for (uint256 i = 0; i < keys.length; i++) {
            q.push(keys[i], bytes32(i));
        }
        assertEq(q.length(), keys.length);
        uint64 prev = 0;
        for (uint256 i = 0; i < keys.length; i++) {
            (uint64 peekKey,) = q.peek();
            (uint64 k, bytes32 id) = q.pop();
            assertEq(k, peekKey);
            assertGe(k, prev, "keys must come out non-decreasing");
            assertEq(keys[uint256(id)], k, "ids stay attached to their keys");
            prev = k;
        }
        assertEq(q.length(), 0);
    }

    function testFuzz_heapInterleavedPushPop(uint64[] memory keys, uint8 popEvery) public {
        vm.assume(keys.length > 0 && keys.length <= 48);
        uint256 every = uint256(popEvery % 5) + 1;
        QueueHarness q = new QueueHarness();
        uint64 lastPopped;
        uint256 live;
        for (uint256 i = 0; i < keys.length; i++) {
            q.push(keys[i], bytes32(i));
            live++;
            if (i % every == 0 && live > 0) {
                (uint64 top,) = q.peek();
                (uint64 k,) = q.pop();
                assertEq(k, top);
                live--;
                lastPopped = k;
            }
        }
        lastPopped;
        assertEq(q.length(), live);
    }
}

contract SettlementFuzzTest is Harness {
    uint256 internal constant DUE = 10 * USDC;

    /// @dev Any deposit amount either settles (>= due, releasing exactly due and returning the excess) or
    ///      is returned in full; funds are always conserved and the escrow always ends empty.
    function testFuzz_depositAmountOutcome(uint256 amount, bool onBase) public {
        amount = bound(amount, 1, 1000 * USDC);
        bytes32 id = _registerOpen(bytes32(uint256(1)), DUE, 1 hours);
        uint256 payerBefore = onBase ? tokB.balanceOf(alice) : tokU.balanceOf(alice);
        bytes32 dep = onBase ? _depositB(alice, id, amount) : _depositU(alice, id, amount);
        pumpAll();

        InvoiceCoordinator.DecisionView memory d = coord.getDepositDecision(dep);
        uint256 payerAfter = onBase ? tokB.balanceOf(alice) : tokU.balanceOf(alice);
        uint256 recip = onBase ? tokB.balanceOf(recipB) : tokU.balanceOf(recipU);
        uint256 escrowBal = onBase ? tokB.balanceOf(address(escB)) : tokU.balanceOf(address(escU));
        if (amount >= DUE) {
            assertEq(uint8(d.decision), uint8(InvoiceTypes.Decision.Accept));
            assertEq(recip, DUE);
            assertEq(payerBefore - payerAfter, DUE, "payer only pays the due amount");
            assertEq(d.refundAmount, amount - DUE);
        } else {
            assertEq(uint8(d.reason), uint8(InvoiceTypes.Reason.Underpaid));
            assertEq(recip, 0);
            assertEq(payerBefore, payerAfter, "partial is returned in full");
            assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
        }
        assertEq(escrowBal, 0, "escrow ends empty");
        assertEq(onBase ? escB.totalLiability() : escU.totalLiability(), 0);
    }

    /// @dev Origin timestamp and observation time around the deadline: a deposit is either the
    ///      winner or fully refunded, never both, and the escrow rejects at/after expiry.
    function testFuzz_expiryBoundary(uint32 depositOffset, uint32 observeDelay) public {
        uint64 dur = 1 hours;
        bytes32 id = _registerOpen(bytes32(uint256(2)), DUE, dur);
        uint64 expiresAt = coord.getInvoice(id).terms.expiresAt;
        uint256 off = bound(depositOffset, 0, 2 hours);
        uint256 ts = expiresAt - 1 hours + off - 30 minutes; // spans [expiry-30m, expiry+90m)
        vm.warp(ts < expiresAt - 1 hours ? expiresAt - 1 hours : ts);
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        try escB.deposit(id, DUE, th) returns (bytes32 dep) {
            assertLt(_now(), expiresAt, "escrow must reject at or after expiry");
            capture();
            vm.warp(_now() + bound(observeDelay, 0, 1 hours));
            observe(_pendingIndex(0));
            InvoiceCoordinator.DecisionView memory d = coord.getDepositDecision(dep);
            if (_now() >= expiresAt) {
                assertEq(uint8(d.reason), uint8(InvoiceTypes.Reason.Expired), "late observation is refunded");
                assertEq(uint8(d.decision), uint8(InvoiceTypes.Decision.Refund));
            } else {
                assertEq(uint8(d.decision), uint8(InvoiceTypes.Decision.Accept));
            }
            pumpAll();
            uint256 bal = tokB.balanceOf(recipB);
            assertTrue(bal == 0 || bal == DUE);
            assertEq(tokB.balanceOf(address(escB)), 0);
        } catch (bytes memory ret) {
            assertGe(_now(), expiresAt, "only a deadline rejection is expected here");
            assertEq(bytes4(ret), InvoiceEscrow.InvoiceExpired.selector);
        }
    }

    function testFuzz_chainMaskValidity(uint8 mask) public {
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(3)), DUE, 1 hours, 3);
        t.chainMask = mask;
        t.baseRecipient = mask & 1 != 0 ? recipB : address(0);
        t.unichainRecipient = mask & 2 != 0 ? recipU : address(0);
        vm.prank(merchant);
        if (mask == 0 || mask > 3) {
            vm.expectRevert(abi.encodeWithSelector(InvoiceCoordinator.InvalidTerms.selector, uint8(3)));
            coord.registerInvoice(t);
        } else {
            bytes32 id = coord.registerInvoice(t);
            pumpAll();
            assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
            assertEq(coord.getInvoice(id).openAckMask, mask);
        }
    }

    function testFuzz_invoiceAmountAndDurationBounds(uint256 amount, uint64 dur) public {
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(4)), amount, 1 hours, 3);
        t.expiresAt = uint64(_now()) + (dur % (60 days));
        bool amountOk = amount >= 1_000_000 && amount <= 100_000_000_000;
        uint64 d = dur % (60 days);
        bool durOk = d >= 600 && d <= 30 days;
        vm.prank(merchant);
        if (!amountOk) {
            vm.expectRevert(abi.encodeWithSelector(InvoiceCoordinator.InvalidTerms.selector, uint8(1)));
            coord.registerInvoice(t);
        } else if (!durOk) {
            vm.expectRevert(abi.encodeWithSelector(InvoiceCoordinator.InvalidTerms.selector, uint8(2)));
            coord.registerInvoice(t);
        } else {
            coord.registerInvoice(t);
        }
    }

    /// @dev Several payers across both chains, arbitrary amounts and arbitrary observation order:
    ///      at most one winner, exactly one due release, every deposit fully accounted for.
    function testFuzz_manyPayersOneWinner(uint256 seed) public {
        bytes32 id = _registerOpen(bytes32(uint256(5)), DUE, 1 hours);
        uint256 n = 2 + (seed % 7);
        address[3] memory who = [alice, bob, carol];
        bytes32[] memory deps = new bytes32[](n);
        uint256[] memory amounts = new uint256[](n);
        bool[] memory onBase = new bool[](n);
        uint256 sumB;
        uint256 sumU;
        for (uint256 i = 0; i < n; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            amounts[i] = 1 + (r % (30 * USDC));
            onBase[i] = (r >> 8) & 1 == 0;
            if (onBase[i]) {
                deps[i] = _depositB(who[r % 3], id, amounts[i]);
                sumB += amounts[i];
            } else {
                deps[i] = _depositU(who[r % 3], id, amounts[i]);
                sumU += amounts[i];
            }
        }
        capture();
        // Observe in a seed-derived order.
        uint256 pend = pendingObservations();
        for (uint256 k = 0; k < pend; k++) {
            uint256 left = pendingObservations();
            observe(_pendingIndex(uint256(keccak256(abi.encode(seed, "o", k))) % left));
        }
        pumpAll();

        uint256 winners;
        uint256 released;
        for (uint256 i = 0; i < n; i++) {
            InvoiceCoordinator.DecisionView memory d = coord.getDepositDecision(deps[i]);
            if (uint8(d.decision) == uint8(InvoiceTypes.Decision.Accept)) {
                winners++;
                released += d.releaseAmount;
                assertGe(amounts[i], DUE);
            }
            assertTrue(uint8(d.decision) != uint8(InvoiceTypes.Decision.None), "every deposit is decided");
            assertEq(d.releaseAmount + d.refundAmount, amounts[i], "allocations sum to received");
        }
        assertLe(winners, 1);
        assertEq(released, winners == 0 ? 0 : DUE);
        assertEq(
            tokB.balanceOf(recipB) + tokU.balanceOf(recipU), released, "merchant gets the due amount once"
        );
        assertEq(tokB.balanceOf(address(escB)) + tokU.balanceOf(address(escU)), 0, "nothing stranded");
        assertEq(escB.totalLiability() + escU.totalLiability(), 0);
        sumB;
        sumU;
    }

    function testFuzz_replayWithMutatedPayloadAlwaysReverts(uint256 mutate, uint8 field) public {
        bytes32 id = _registerOpen(bytes32(uint256(6)), DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, 20 * USDC);
        bytes32 th = _termsHash(id);
        bytes32 op = keccak256("fixed-op");
        (bool ok,) = proxyB.deliver(address(escB), address(coord), Payloads.release(op, id, dep, th, DUE));
        assertTrue(ok);
        uint256 f = field % 3;
        mutate = bound(mutate, 1, type(uint128).max);
        bytes memory p;
        if (f == 0) p = Payloads.release(op, id, dep, th, DUE + mutate);
        else if (f == 1) p = Payloads.release(op, id, dep, bytes32(uint256(th) ^ mutate), DUE);
        else p = Payloads.release(op, id, bytes32(uint256(dep) ^ mutate), th, DUE);
        (bool ok2, bytes memory ret) = proxyB.deliver(address(escB), address(coord), p);
        assertFalse(ok2);
        assertEq(bytes4(ret), InvoiceEscrow.PayloadMismatch.selector);
        assertEq(escB.getDeposit(dep).released, DUE);
    }

    function testFuzz_identifiersAreDeterministicAndDistinct(bytes32 s1, bytes32 s2, address m) public {
        vm.assume(s1 != s2);
        bytes32 a = keccak256(
            abi.encode(keccak256(bytes("tallyback.invoice.v1")), block.chainid, address(coord), m, s1)
        );
        bytes32 b = keccak256(
            abi.encode(keccak256(bytes("tallyback.invoice.v1")), block.chainid, address(coord), m, s2)
        );
        assertTrue(a != b);
        bytes32 o1 = InvoiceTypes.opId(address(coord), a, BASE_ID, InvoiceTypes.OpKind.Release, a, 1);
        bytes32 o2 = InvoiceTypes.opId(address(coord), a, BASE_ID, InvoiceTypes.OpKind.Refund, a, 1);
        assertTrue(o1 != o2, "release and refund ids are distinct");
    }
}
