// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { InvoiceCoordinator } from "../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../src/escrow/InvoiceEscrow.sol";
import { IInvoiceEscrow } from "../src/interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../src/libraries/InvoiceTypes.sol";
import { MockUSDC } from "./mocks/MockUSDC.sol";
import { MockSystem } from "./mocks/MockSystem.sol";
import { MockProxy } from "./mocks/MockProxy.sol";

/// @dev Isolated deterministic test harness. It stands in for the Reactive network: it captures escrow
///      events, lets a test choose when and in what order the coordinator observes them, and delivers
///      requested callbacks through a proxy double. It is never used by the live product.
abstract contract Harness is Test {
    address internal constant SYSTEM_ADDR = 0x8888888888888888888888888888888888888888;
    uint256 internal constant BASE_ID = 84_532;
    uint256 internal constant UNI_ID = 1301;
    uint256 internal constant CRON100 = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;
    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;

    uint256 internal constant USDC = 1_000_000;

    MockSystem internal sys;
    MockUSDC internal tokB;
    MockUSDC internal tokU;
    MockProxy internal proxyB;
    MockProxy internal proxyU;
    InvoiceEscrow internal escB;
    InvoiceEscrow internal escU;
    InvoiceCoordinator internal coord;

    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal merchant = makeAddr("merchant");
    address internal recipB = makeAddr("recipientBase");
    address internal recipU = makeAddr("recipientUni");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal carol = makeAddr("carol");

    struct Observation {
        uint256 chainId;
        IReactive.LogRecord log;
        bool consumed;
    }

    Observation[] internal obs;
    uint256 internal cbCursor;
    uint256 internal txCounter;
    uint256 internal logCounter;
    /// @dev When true, `pumpAll` also simulates a cron wakeup each round (as Lasna would).
    bool internal cronOn = true;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        vm.etch(SYSTEM_ADDR, address(new MockSystem()).code);
        sys = MockSystem(payable(SYSTEM_ADDR));

        tokB = new MockUSDC();
        tokU = new MockUSDC();
        proxyB = new MockProxy();
        proxyU = new MockProxy();

        coord = new InvoiceCoordinator(
            owner,
            operator,
            InvoiceCoordinator.Params({
                baseChainId: BASE_ID,
                unichainChainId: UNI_ID,
                minDuration: 600,
                maxDuration: 30 days,
                maxActiveInvoices: 100,
                maxRegistrationsPerDay: 10,
                cronTopic: CRON100
            })
        );
        escB = new InvoiceEscrow(
            IPayable(payable(address(proxyB))), address(coord), IERC20(address(tokB)), 1_000_000 * USDC, 20
        );
        escU = new InvoiceEscrow(
            IPayable(payable(address(proxyU))), address(coord), IERC20(address(tokU)), 1_000_000 * USDC, 20
        );

        vm.startPrank(owner);
        coord.configureRegistry(address(escB), address(escU), address(tokB), address(tokU));
        coord.freezeRegistryAndSubscribe();
        vm.stopPrank();

        for (uint256 i = 0; i < 3; i++) {
            address who = i == 0 ? alice : (i == 1 ? bob : carol);
            tokB.mint(who, 1_000_000 * USDC);
            tokU.mint(who, 1_000_000 * USDC);
            vm.startPrank(who);
            tokB.approve(address(escB), type(uint256).max);
            tokU.approve(address(escU), type(uint256).max);
            vm.stopPrank();
        }
        vm.recordLogs();
    }

    /// @dev Always read time through the cheatcode: with via_ir the compiler may otherwise reuse
    ///      a cached `block.timestamp` across a `vm.warp` inside one function.
    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    /*//////////////////////////////////////////////////////////////
                              BUILDERS
    //////////////////////////////////////////////////////////////*/

    function _terms(bytes32 salt, uint256 amount, uint64 expiresIn, uint8 mask)
        internal
        view
        returns (InvoiceTypes.Terms memory t)
    {
        t = InvoiceTypes.Terms({
            merchant: merchant,
            salt: salt,
            amount: amount,
            expiresAt: uint64(_now()) + expiresIn,
            chainMask: mask,
            baseRecipient: mask & 1 != 0 ? recipB : address(0),
            unichainRecipient: mask & 2 != 0 ? recipU : address(0),
            metadataHash: keccak256("metadata")
        });
    }

    function _register(bytes32 salt, uint256 amount, uint64 expiresIn, uint8 mask)
        internal
        returns (bytes32 id)
    {
        InvoiceTypes.Terms memory t = _terms(salt, amount, expiresIn, mask);
        vm.prank(merchant);
        id = coord.registerInvoice(t);
    }

    /// @dev Registers on both chains and runs prepare then open to completion.
    function _registerOpen(bytes32 salt, uint256 amount, uint64 expiresIn) internal returns (bytes32 id) {
        id = _register(salt, amount, expiresIn, 3);
        pumpAll();
        assertEq(
            uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open), "invoice should be open"
        );
        assertEq(coord.getInvoice(id).openAckMask, 3, "open acks");
    }

    function _termsHash(bytes32 id) internal view returns (bytes32) {
        return coord.getInvoice(id).termsHash;
    }

    /*//////////////////////////////////////////////////////////////
                            TRANSPORT SIMULATION
    //////////////////////////////////////////////////////////////*/

    function _chainIdOf(address emitter) internal view returns (uint256) {
        if (emitter == address(escB)) return BASE_ID;
        if (emitter == address(escU)) return UNI_ID;
        return 0;
    }

    /// @dev Pulls new logs and records those emitted by the escrows as pending observations.
    function capture() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            uint256 cid = _chainIdOf(logs[i].emitter);
            if (cid == 0 || logs[i].topics.length < 2) continue;
            bytes32 t0 = logs[i].topics[0];
            if (
                t0 != keccak256("DepositReceived(bytes32,bytes32,address,bytes32,uint256,uint64)")
                    && t0
                        != keccak256(
                            "OperationApplied(bytes32,bytes32,uint8,bytes32,bytes32,uint8,uint256,address)"
                        )
            ) continue;
            IReactive.LogRecord memory r;
            r.chainId = cid;
            r.contractAddress = logs[i].emitter;
            r.topic0 = uint256(t0);
            r.topic1 = uint256(logs[i].topics[1]);
            r.topic2 = logs[i].topics.length > 2 ? uint256(logs[i].topics[2]) : 0;
            r.topic3 = logs[i].topics.length > 3 ? uint256(logs[i].topics[3]) : 0;
            r.data = logs[i].data;
            r.blockNumber = block.number;
            r.opCode = logs[i].topics.length;
            r.blockHash = uint256(keccak256(abi.encode("block", block.number)));
            r.txHash = uint256(keccak256(abi.encode("tx", ++txCounter)));
            r.logIndex = ++logCounter;
            obs.push();
            Observation storage o = obs[obs.length - 1];
            o.chainId = cid;
            o.log = r;
        }
    }

    function pendingObservations() internal view returns (uint256 n) {
        for (uint256 i = 0; i < obs.length; i++) {
            if (!obs[i].consumed) n++;
        }
    }

    /// @dev Index in `obs` of the nth not-yet-consumed observation.
    function _pendingIndex(uint256 nth) internal view returns (uint256) {
        uint256 seen;
        for (uint256 i = 0; i < obs.length; i++) {
            if (obs[i].consumed) continue;
            if (seen == nth) return i;
            seen++;
        }
        revert("no such pending observation");
    }

    /// @dev Lasna observes one captured escrow log (as the system contract would call `react`).
    function observe(uint256 i) internal {
        vm.prank(SYSTEM_ADDR);
        coord.react(obs[i].log);
        obs[i].consumed = true;
    }

    /// @dev Replays a log without consuming it (duplicate observation).
    function observeAgain(uint256 i) internal {
        vm.prank(SYSTEM_ADDR);
        coord.react(obs[i].log);
    }

    function observeAll() internal {
        for (uint256 i = 0; i < obs.length; i++) {
            if (!obs[i].consumed) observe(i);
        }
    }

    function callbacksPending() internal view returns (uint256) {
        return sys.callbackCount() - cbCursor;
    }

    function _deliverCallback(uint256 i) internal returns (bool ok, bytes memory ret) {
        ISystemContract.CallbackConfiguration_V_1_0 memory c = sys.callbackAt(i);
        MockProxy p = c.chainId == BASE_ID ? proxyB : proxyU;
        (ok, ret) = p.deliverMetered(c.recipient, address(coord), c.payload, c.gasLimit);
    }

    /// @dev Delivers callback `i` (request order) through the matching proxy.
    function deliver(uint256 i) internal returns (bool ok) {
        (ok,) = _deliverCallback(i);
    }

    function deliverAllPending() internal returns (uint256 failed) {
        uint256 end = sys.callbackCount();
        for (uint256 i = cbCursor; i < end; i++) {
            (bool ok,) = _deliverCallback(i);
            if (!ok) failed++;
        }
        cbCursor = end;
    }

    /// @dev Runs capture/observe/deliver until nothing is left, bounded.
    function pumpAll() internal {
        for (uint256 round = 0; round < 40; round++) {
            capture();
            if (cronOn) _runCron();
            uint256 pend = pendingObservations();
            uint256 cb = callbacksPending();
            if (pend == 0 && cb == 0) return;
            observeAll();
            deliverAllPending();
        }
        revert("pump did not quiesce");
    }

    function _runCron() internal {
        vm.prank(SYSTEM_ADDR);
        IReactive.LogRecord memory r;
        r.chainId = block.chainid;
        r.contractAddress = LEGACY_SYSTEM_ADDR;
        r.topic0 = CRON100;
        r.opCode = 1;
        r.data = abi.encode(block.number);
        coord.react(r);
    }

    /*//////////////////////////////////////////////////////////////
                               ACTIONS
    //////////////////////////////////////////////////////////////*/

    function _depositB(address who, bytes32 id, uint256 amount) internal returns (bytes32 depId) {
        bytes32 th = _termsHash(id);
        vm.prank(who);
        depId = escB.deposit(id, amount, th);
    }

    function _depositU(address who, bytes32 id, uint256 amount) internal returns (bytes32 depId) {
        bytes32 th = _termsHash(id);
        vm.prank(who);
        depId = escU.deposit(id, amount, th);
    }
}
