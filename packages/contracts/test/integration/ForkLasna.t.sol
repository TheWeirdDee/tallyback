// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test, Vm } from "forge-std/Test.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";

import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

/// @notice Fork test of the coordinator against the REAL Lasna system contract at 0x8888...8888. The
///         system contract is real; the network that would call `react` is not, so `react` is invoked by
///         impersonating the system contract. This measures the real gas of `subscribe` and
///         `requestCallbackV_1_0` and proves the coordinator's calls are accepted by the real system.
///         Run with: RUN_FORK_TESTS=1 LASNA_RPC_URL=https://lasna-rpc.rnk.dev/ forge test --match-path 'test/integration/ForkLasna.t.sol'
contract ForkLasnaTest is Test {
    address internal constant SYSTEM_ADDR = 0x8888888888888888888888888888888888888888;
    uint256 internal constant CRON100 = 0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;
    uint256 internal constant USDC_UNIT = 1_000_000;

    InvoiceCoordinator internal coord;
    address internal owner = makeAddr("owner");
    address internal operator = makeAddr("operator");
    address internal merchant = makeAddr("merchant");
    address internal escrowBase = makeAddr("escrowBase");
    address internal escrowUni = makeAddr("escrowUni");

    function setUp() public {
        if (!vm.envOr("RUN_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envString("LASNA_RPC_URL"));
        assertEq(block.chainid, 5_318_007);
        coord = new InvoiceCoordinator(
            owner, operator, InvoiceCoordinator.Params(84_532, 1301, 600, 30 days, 100, 10, CRON100)
        );
        vm.startPrank(owner);
        coord.configureRegistry(escrowBase, escrowUni, makeAddr("tokB"), makeAddr("tokU"));
        uint256 g = gasleft();
        coord.freezeRegistryAndSubscribe();
        emit log_named_uint("freezeRegistryAndSubscribe with real SYSTEM.subscribe x5 (gas)", g - gasleft());
        vm.stopPrank();
    }

    function test_realSystemAcceptsSubscribeAndCallbackRequests() public {
        InvoiceTypes.Terms memory t = InvoiceTypes.Terms({
            merchant: merchant,
            salt: bytes32(uint256(1)),
            amount: 10 * USDC_UNIT,
            expiresAt: uint64(block.timestamp + 1 hours),
            chainMask: 3,
            baseRecipient: makeAddr("rB"),
            unichainRecipient: makeAddr("rU"),
            metadataHash: bytes32(0)
        });
        vm.recordLogs();
        uint256 g = gasleft();
        vm.prank(merchant);
        bytes32 id = coord.registerInvoice(t);
        emit log_named_uint("registerInvoice, 2 real callback requests (gas)", g - gasleft());

        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 requests;
        uint256 failed;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == SYSTEM_ADDR && logs[i].topics.length == 4) requests++;
            if (logs[i].topics[0] == keccak256("OperationRequestFailed(bytes32,uint32,bytes32)")) failed++;
        }
        emit log_named_uint("CallbackRequest events from the real system", requests);
        assertEq(failed, 0, "the real system must accept the requests");
        assertEq(requests, 2, "one PREPARE request per chain was recorded by the real system");
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Preparing));
        emit log_named_uint("real system debt of coordinator", coord.debt());
    }

    function test_reactGasWithRealSystem() public {
        // Register, then simulate the escrows' ACKs and a deposit through impersonated system calls.
        InvoiceTypes.Terms memory t = InvoiceTypes.Terms({
            merchant: merchant,
            salt: bytes32(uint256(2)),
            amount: 10 * USDC_UNIT,
            expiresAt: uint64(block.timestamp + 1 hours),
            chainMask: 1,
            baseRecipient: makeAddr("rB"),
            unichainRecipient: address(0),
            metadataHash: bytes32(0)
        });
        vm.prank(merchant);
        bytes32 id = coord.registerInvoice(t);
        bytes32 th = coord.getInvoice(id).termsHash;
        bytes32 prepOp = InvoiceTypes.opId(address(coord), id, 84_532, InvoiceTypes.OpKind.Prepare, id, 1);
        bytes32 payloadHash = coord.getOperation(prepOp).payloadHash;
        IReactive.LogRecord memory ack;
        ack.chainId = 84_532;
        ack.contractAddress = escrowBase;
        ack.topic0 = uint256(
            keccak256("OperationApplied(bytes32,bytes32,uint8,bytes32,bytes32,uint8,uint256,address)")
        );
        ack.topic1 = uint256(prepOp);
        ack.topic2 = uint256(id);
        ack.topic3 = uint256(InvoiceTypes.OpKind.Prepare);
        ack.opCode = 4;
        ack.data = abi.encode(id, payloadHash, uint256(1), 10 * USDC_UNIT, uint256(uint160(t.baseRecipient)));
        vm.prank(SYSTEM_ADDR);
        uint256 g = gasleft();
        coord.react(ack);
        emit log_named_uint("react(prepare ACK that opens) with real system (gas)", g - gasleft());
        assertEq(uint8(coord.getInvoice(id).phase), uint8(InvoiceTypes.InvoicePhase.Open));

        // Deposit of 25 USDC against a 10 USDC invoice: winner with excess.
        IReactive.LogRecord memory dep;
        dep.chainId = 84_532;
        dep.contractAddress = escrowBase;
        dep.topic0 = uint256(keccak256("DepositReceived(bytes32,bytes32,address,bytes32,uint256,uint64)"));
        dep.topic1 = uint256(id);
        dep.topic2 = uint256(keccak256("dep-1"));
        dep.topic3 = uint256(uint160(makeAddr("payer")));
        dep.opCode = 4;
        dep.data = abi.encode(th, 25 * USDC_UNIT, uint256(block.timestamp));
        vm.prank(SYSTEM_ADDR);
        g = gasleft();
        coord.react(dep);
        uint256 used = g - gasleft();
        emit log_named_uint("react(DepositReceived) winner + excess with REAL system (gas)", used);
        assertLt(used, 900_000, "must fit the reactive transaction cap with real system costs");
        assertEq(coord.getInvoice(id).winnerDepositId, keccak256("dep-1"));

        // Cron tick that dispatches the lazily created CLOSE operations.
        IReactive.LogRecord memory cron;
        cron.chainId = block.chainid;
        cron.contractAddress = 0x0000000000000000000000000000000000fffFfF;
        cron.topic0 = CRON100;
        cron.opCode = 1;
        vm.prank(SYSTEM_ADDR);
        g = gasleft();
        coord.react(cron);
        emit log_named_uint("cron tick dispatching CLOSE with REAL system (gas)", g - gasleft());
    }
}
