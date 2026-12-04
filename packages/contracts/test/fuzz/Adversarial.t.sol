// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { Harness } from "../Harness.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

/// @notice Adversarial fuzzing: callback gas starvation, privilege boundaries and callback sender identity.
///         Complements Fuzz.t.sol (arithmetic and boundaries) and the invariant suite (random sequences).
contract AdversarialFuzzTest is Harness {
    uint256 internal constant DUE = 10 * USDC;

    /// @dev Opens a Base invoice, deposits the exact amount and records the decision, withholding every
    ///      callback. Returns the invoice, the release operation and the index of its callback request.
    function _decidedRelease(bytes32 salt) internal returns (bytes32 id, bytes32 relOp, uint256 cbIndex) {
        id = _registerOpen(salt, DUE, 1 hours);
        bytes32 dep = _depositB(alice, id, DUE);
        capture();
        cronOn = false;
        observe(_pendingIndex(0));
        relOp = coord.getDepositDecision(dep).releaseOpId;
        bytes32 h = coord.getOperation(relOp).payloadHash;
        uint256 n = sys.callbackCount();
        cbIndex = type(uint256).max;
        for (uint256 i = cbCursor; i < n; i++) {
            if (keccak256(sys.callbackAt(i).payload) == h) cbIndex = i;
        }
        require(cbIndex != type(uint256).max, "release callback not requested");
        cbCursor = n; // withheld: the test decides how each one is delivered
    }

    function injectExt(address reactive, bytes calldata payload) external pure returns (bytes memory) {
        return abi.encodePacked(payload[0:4], abi.encode(reactive), payload[36:]);
    }

    /// @notice Whatever gas the relayer is given, a release delivery is all-or-nothing, and after the
    ///         normal recovery path the recipient holds exactly the amount due: never zero, never twice.
    function testFuzz_starvedReleaseIsAtomicAndRecoversExactlyOnce(uint64 gasSeed) public {
        (, bytes32 relOp, uint256 cbIndex) = _decidedRelease(bytes32(uint256(0xa11)));
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(cbIndex);
        uint64 gasLimit = uint64(bound(gasSeed, 0, 2 * uint256(c.gasLimit)));
        uint256 escrowBefore = tokB.balanceOf(address(escB));

        (bool ok,) = proxyB.deliverMetered(c.recipient, address(coord), c.payload, gasLimit);

        uint256 paid = tokB.balanceOf(recipB);
        if (ok) {
            assertEq(paid, DUE, "a successful delivery pays in full");
            assertEq(tokB.balanceOf(address(escB)), escrowBefore - DUE, "and only from the escrow");
        } else {
            assertEq(paid, 0, "a failed delivery pays nothing");
            assertEq(tokB.balanceOf(address(escB)), escrowBefore, "and leaves the escrow untouched");
        }
        assertTrue(gasLimit >= c.gasLimit ? ok : true, "the configured limit always suffices");

        // Recovery: anyone re-requests the same recorded payload once it is due, then the system settles.
        vm.warp(coord.getOperation(relOp).nextEligibleAt);
        vm.prank(carol);
        coord.retryOperation(relOp);
        cronOn = true;
        pumpAll();
        assertEq(tokB.balanceOf(recipB), DUE, "paid exactly once after recovery");
        assertEq(uint8(coord.getOperation(relOp).state), uint8(InvoiceTypes.OpState.Acked));
    }

    /// @notice Owner, operator and system-only entry points refuse every other caller and change nothing.
    function testFuzz_strangersCannotUsePrivilegedCoordinatorCalls(address caller) public {
        vm.assume(caller != owner && caller != operator && caller != SYSTEM_ADDR);
        bool cronBefore = coord.cronEnabled();
        uint64 gasBefore = coord.callbackGas(uint8(InvoiceTypes.OpKind.Release));

        vm.startPrank(caller);
        vm.expectRevert();
        coord.setCronEnabled(!cronBefore);
        vm.expectRevert();
        coord.setOperator(caller);
        vm.expectRevert();
        coord.setCallbackGas(InvoiceTypes.OpKind.Release, 1);
        vm.expectRevert();
        coord.setIntakePaused(true);
        IReactive.LogRecord memory r;
        r.chainId = BASE_ID;
        r.contractAddress = address(escB);
        vm.expectRevert();
        coord.react(r);
        vm.stopPrank();

        assertEq(coord.cronEnabled(), cronBefore);
        assertEq(coord.callbackGas(uint8(InvoiceTypes.OpKind.Release)), gasBefore);
        assertFalse(coord.intakePaused());
    }

    /// @notice An escrow callback is accepted only from its proxy carrying the coordinator's identity: a
    ///         direct call from any address, or the proxy carrying any other identity, moves no funds.
    function testFuzz_escrowCallbacksRequireProxyAndCoordinatorIdentity(address caller, address fakeReactive)
        public
    {
        vm.assume(caller != address(proxyB));
        vm.assume(fakeReactive != address(coord));
        (,, uint256 cbIndex) = _decidedRelease(bytes32(uint256(0xb22)));
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(cbIndex);

        bytes memory genuine = this.injectExt(address(coord), c.payload);
        vm.prank(caller);
        (bool ok,) = address(escB).call(genuine);
        assertFalse(ok, "direct call outside the proxy");

        (ok,) = proxyB.deliver(c.recipient, fakeReactive, c.payload);
        assertFalse(ok, "proxy delivery claiming another reactive contract");
        assertEq(tokB.balanceOf(recipB), 0, "no funds moved");

        // Sanity: the same payload through the proxy with the coordinator's identity does apply.
        (ok,) = proxyB.deliver(c.recipient, address(coord), c.payload);
        assertTrue(ok, "genuine delivery applies");
        assertEq(tokB.balanceOf(recipB), DUE);
    }
}
