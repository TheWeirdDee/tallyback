// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { IInvoiceEscrow } from "../../src/interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";
import { Payloads } from "../../src/libraries/Payloads.sol";

contract ActivationTest is Harness {
    function test_subscriptionsAreExact() public view {
        // 2 escrows x (DepositReceived, OperationApplied) + cron
        assertEq(sys.subCount(), 5);
        assertEq(sys.subAt(0).chainId, BASE_ID);
        assertEq(sys.subAt(0).target, address(escB));
        assertEq(
            sys.subAt(0).topic0,
            uint256(keccak256("DepositReceived(bytes32,bytes32,address,bytes32,uint256,uint64)"))
        );
        assertEq(
            sys.subAt(1).topic0,
            uint256(
                keccak256("OperationApplied(bytes32,bytes32,uint8,bytes32,bytes32,uint8,uint256,address)")
            )
        );
        assertEq(sys.subAt(2).chainId, UNI_ID);
        assertEq(sys.subAt(2).target, address(escU));
        assertEq(sys.subAt(4).chainId, block.chainid);
        assertEq(sys.subAt(4).target, LEGACY_SYSTEM_ADDR);
        assertEq(sys.subAt(4).topic0, CRON100);
    }

    function test_registryOnlyOnceAndFrozen() public {
        vm.startPrank(owner);
        vm.expectRevert(InvoiceCoordinator.RegistryAlreadyConfigured.selector);
        coord.configureRegistry(address(escB), address(escU), address(tokB), address(tokU));
        vm.expectRevert(InvoiceCoordinator.RegistryFrozen.selector);
        coord.freezeRegistryAndSubscribe();
        vm.stopPrank();
    }

    /// @dev The same deployer and nonce on two chains yields the same escrow address; an escrow is
    ///      identified by (chainId, address), so equal addresses are valid.
    function test_registryAllowsIdenticalEscrowAddressesOnDifferentChains() public {
        InvoiceCoordinator c = new InvoiceCoordinator(
            owner, operator, InvoiceCoordinator.Params(BASE_ID, UNI_ID, 600, 30 days, 100, 10, CRON100)
        );
        vm.prank(owner);
        c.configureRegistry(address(escB), address(escB), address(tokB), address(tokU));
        assertEq(c.chainConfig(0).escrow, c.chainConfig(1).escrow);
    }

    function test_registryOnlyOwner() public {
        vm.prank(alice);
        vm.expectRevert();
        coord.configureRegistry(address(escB), address(escU), address(tokB), address(tokU));
    }

    function test_registerRequiresFrozenRegistry() public {
        InvoiceCoordinator c = new InvoiceCoordinator(
            owner, operator, InvoiceCoordinator.Params(BASE_ID, UNI_ID, 600, 30 days, 100, 10, CRON100)
        );
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(1)), 5 * USDC, 1 hours, 3);
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.RegistryNotFrozen.selector);
        c.registerInvoice(t);
    }

    function test_registerCreatesPreparingInvoiceAndCallbacks() public {
        bytes32 id = _register(bytes32(uint256(1)), 10 * USDC, 1 hours, 3);
        InvoiceCoordinator.InvoiceView memory v = coord.getInvoice(id);
        assertEq(uint8(v.phase), uint8(InvoiceTypes.InvoicePhase.Preparing));
        assertEq(v.version, 1);
        assertEq(v.terms.amount, 10 * USDC);
        assertEq(coord.activeInvoices(), 1);
        assertEq(sys.callbackCount(), 2, "one PREPARE per chain");
        assertEq(sys.callbackAt(0).chainId, BASE_ID);
        assertEq(sys.callbackAt(1).chainId, UNI_ID);
        assertEq(sys.callbackAt(0).recipient, address(escB));
        // The first payload argument is the placeholder the proxy overwrites.
        assertEq(bytes32(sys.callbackAt(0).payload.length) != 0, true);
        (uint256 expiryQ,) = coord.queueLengths();
        assertEq(expiryQ, 1);
    }

    function test_invoiceIdAndTermsHashAreCanonical() public {
        bytes32 salt = bytes32(uint256(77));
        InvoiceTypes.Terms memory t = _terms(salt, 10 * USDC, 1 hours, 3);
        bytes32 expectedId = keccak256(
            abi.encode(
                keccak256(bytes("tallyback.invoice.v1")), block.chainid, address(coord), merchant, salt
            )
        );
        vm.prank(merchant);
        bytes32 id = coord.registerInvoice(t);
        assertEq(id, expectedId);
        bytes32 expectedHash = keccak256(
            abi.encode(
                keccak256(bytes("tallyback.terms.v1")),
                id,
                t.merchant,
                t.salt,
                t.amount,
                t.expiresAt,
                t.chainMask,
                t.baseRecipient,
                t.unichainRecipient,
                t.metadataHash,
                address(escB),
                address(escU),
                address(tokB),
                address(tokU)
            )
        );
        assertEq(coord.getInvoice(id).termsHash, expectedHash);
    }

    function test_activationRequiresBothPrepareAcksThenOpen() public {
        bytes32 id = _register(bytes32(uint256(2)), 10 * USDC, 1 hours, 3);
        // Deliver only the Base prepare first.
        assertTrue(deliver(0));
        capture();
        observe(_pendingIndex(0));
        assertEq(
            uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Preparing), "still preparing"
        );
        assertEq(coord.getInvoice(id).prepareAckMask, 1);
        assertEq(sys.callbackCount(), 2, "no OPEN yet");
        // Escrow must not accept payment before OPEN.
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escB.deposit(id, 10 * USDC, th);

        // Unichain prepare ack completes activation.
        assertTrue(deliver(1));
        capture();
        observe(_pendingIndex(0));
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
        assertEq(coord.getInvoice(id).version, 2);
        assertEq(sys.callbackCount(), 4, "OPEN for both chains");
        cbCursor = 2;
        pumpAll();
        assertEq(coord.getInvoice(id).openAckMask, 3);
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Open));
        assertEq(uint8(escU.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Open));
    }

    function test_singleChainInvoiceOnlyPreparesThatChain() public {
        bytes32 id = _register(bytes32(uint256(3)), 10 * USDC, 1 hours, 1);
        assertEq(sys.callbackCount(), 1);
        pumpAll();
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));
        assertEq(uint8(escU.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.None));
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escU.deposit(id, 10 * USDC, th);
    }

    function test_registerRejectsInvalidTerms() public {
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);

        t.amount = 1_000_000 - 1;
        _expectInvalid(t, 1);
        t.amount = 100_000_000_000 + 1;
        _expectInvalid(t, 1);

        t = _terms(bytes32(uint256(9)), 10 * USDC, 599, 3);
        _expectInvalid(t, 2);
        t = _terms(bytes32(uint256(9)), 10 * USDC, 30 days + 1, 3);
        _expectInvalid(t, 2);

        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);
        t.chainMask = 0;
        _expectInvalid(t, 3);
        t.chainMask = 4;
        _expectInvalid(t, 3);

        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 1);
        t.unichainRecipient = recipU; // disabled chain must have no recipient
        _expectInvalid(t, 4);

        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);
        t.baseRecipient = address(0);
        _expectInvalid(t, 5);
        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);
        t.baseRecipient = address(escB);
        _expectInvalid(t, 5);
        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);
        t.unichainRecipient = address(tokU);
        _expectInvalid(t, 5);
        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);
        t.baseRecipient = address(coord);
        _expectInvalid(t, 5);

        t = _terms(bytes32(uint256(9)), 10 * USDC, 1 hours, 3);
        t.salt = bytes32(0);
        _expectInvalid(t, 6);
    }

    function _expectInvalid(InvoiceTypes.Terms memory t, uint8 code) internal {
        vm.prank(merchant);
        vm.expectRevert(abi.encodeWithSelector(InvoiceCoordinator.InvalidTerms.selector, code));
        coord.registerInvoice(t);
    }

    function test_registerOnlyByMerchantAccount() public {
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(4)), 10 * USDC, 1 hours, 3);
        vm.prank(alice);
        vm.expectRevert(InvoiceCoordinator.NotMerchant.selector);
        coord.registerInvoice(t);
    }

    function test_duplicateSaltRejected() public {
        _register(bytes32(uint256(5)), 10 * USDC, 1 hours, 3);
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(5)), 11 * USDC, 2 hours, 1);
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.AlreadyRegistered.selector);
        coord.registerInvoice(t);
    }

    function test_dailyRegistrationLimit() public {
        for (uint256 i = 0; i < 10; i++) {
            _register(bytes32(i + 100), 10 * USDC, 1 hours, 3);
        }
        InvoiceTypes.Terms memory t = _terms(bytes32(uint256(999)), 10 * USDC, 1 hours, 3);
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.RegistrationRateLimited.selector);
        coord.registerInvoice(t);
        // The next UTC day resets the allowance.
        vm.warp(_now() + 1 days);
        t = _terms(bytes32(uint256(999)), 10 * USDC, 1 hours, 3);
        vm.prank(merchant);
        coord.registerInvoice(t);
    }

    function test_activeInvoiceCap() public {
        for (uint256 i = 0; i < 100; i++) {
            address m = address(uint160(0x10000 + i));
            InvoiceTypes.Terms memory t = _terms(bytes32(i + 1), 10 * USDC, 1 hours, 3);
            t.merchant = m;
            vm.prank(m);
            coord.registerInvoice(t);
        }
        assertEq(coord.activeInvoices(), 100);
        InvoiceTypes.Terms memory extra = _terms(bytes32(uint256(5000)), 10 * USDC, 1 hours, 3);
        vm.prank(merchant);
        vm.expectRevert(InvoiceCoordinator.ActiveInvoiceCapReached.selector);
        coord.registerInvoice(extra);
    }

    function test_openBeforePrepareIsRetriableAtEscrow() public {
        bytes32 id = _register(bytes32(uint256(6)), 10 * USDC, 1 hours, 1);
        bytes32 th = _termsHash(id);
        bytes32 opId = keccak256("open-op");
        bytes memory payload = Payloads.open(opId, id, th, 2);
        (bool ok, bytes memory ret) = proxyB.deliver(address(escB), address(coord), payload);
        assertFalse(ok);
        assertEq(bytes4(ret), InvoiceEscrow.NotPrepared.selector);
        // Nothing was recorded; a later prepare then open succeeds.
        pumpAll();
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Open));
    }

    function test_closeBeforePrepareLeavesTombstoneAndBlocksReopen() public {
        bytes32 id = _register(bytes32(uint256(7)), 10 * USDC, 1 hours, 1);
        // Cancel immediately: close is requested before the escrow has seen any prepare.
        vm.prank(merchant);
        coord.cancelInvoice(id);
        // Deliver CLOSE first, then the (superseded but already requested) PREPARE, then OPEN.
        uint256 n = sys.callbackCount();
        assertEq(n, 1, "only the PREPARE was requested; CLOSE is queued for the next cron tick");
        coord.processDue(8);
        n = sys.callbackCount();
        assertEq(n, 2, "cron dispatched CLOSE");
        // CLOSE is delivered first.
        (, bytes memory rc) = _deliverCallback(n - 1);
        rc;
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
        // Late PREPARE must be acknowledged as STALE_IGNORED and must not reopen.
        assertTrue(deliver(0));
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
        bytes32 prepOp = InvoiceTypes.opId(address(coord), id, BASE_ID, InvoiceTypes.OpKind.Prepare, id, 1);
        assertEq(escB.getOperationResult(prepOp).result, InvoiceTypes.RESULT_STALE_IGNORED);
        // A later OPEN is stale too.
        bytes32 openOp = keccak256("late-open");
        (bool ok,) =
            proxyB.deliver(address(escB), address(coord), Payloads.open(openOp, id, _termsHash(id), 2));
        assertTrue(ok);
        assertEq(escB.getOperationResult(openOp).result, InvoiceTypes.RESULT_STALE_IGNORED);
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
        bytes32 th = _termsHash(id);
        vm.prank(alice);
        vm.expectRevert(InvoiceEscrow.NotOpen.selector);
        escB.deposit(id, 10 * USDC, th);
    }

    function test_staleAckNeverCountsTowardActivation() public {
        // Prepare ack arrives as STALE_IGNORED only after a close; the invoice must stay cancelled.
        bytes32 id = _register(bytes32(uint256(8)), 10 * USDC, 1 hours, 3);
        vm.prank(merchant);
        coord.cancelInvoice(id);
        pumpAll(); // delivers prepares (stale), closes etc.
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Cancelled));
        assertEq(coord.getInvoice(id).prepareAckMask, 0, "stale ack must not set prepare mask");
        assertEq(uint8(escB.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
        assertEq(uint8(escU.getLocalInvoice(id).phase), uint8(InvoiceTypes.LocalPhase.Closed));
    }

    function test_versionsNeverReused() public {
        bytes32 id = _registerOpen(bytes32(uint256(10)), 10 * USDC, 1 hours);
        // A prepare with version 2 or a close with version 1 is rejected.
        bytes32 th = _termsHash(id);
        (bool ok, bytes memory ret) = proxyB.deliver(
            address(escB),
            address(coord),
            Payloads.prepare(keccak256("x"), id, th, 2, 10 * USDC, uint64(_now() + 1 hours), recipB)
        );
        assertFalse(ok);
        assertEq(bytes4(ret), InvoiceEscrow.BadVersion.selector);
        (ok, ret) =
            proxyB.deliver(address(escB), address(coord), Payloads.close(keccak256("y"), id, th, 1, 0));
        assertFalse(ok);
        assertEq(bytes4(ret), InvoiceEscrow.BadVersion.selector);
    }
}
