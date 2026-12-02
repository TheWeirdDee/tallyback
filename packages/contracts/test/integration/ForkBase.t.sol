// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test } from "forge-std/Test.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";

import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";
import { Payloads } from "../../src/libraries/Payloads.sol";

/// @notice Fork test of the escrow against the real USDC and the real Reactive callback proxy on a
///         public testnet. It impersonates the proxy (the only caller the escrow accepts), so it proves
///         token-level behaviour (decimals, transfers, balance deltas) but is NOT a live Omni run: the
///         live callback evidence is produced by the deployed system and checked by `evidence:verify`.
///         Run with: RUN_FORK_TESTS=1 BASE_RPC_URL=... UNICHAIN_RPC_URL=... forge test --match-path 'test/integration/*'
abstract contract ForkEscrowBase is Test {
    uint256 internal constant USDC_UNIT = 1_000_000;
    address internal coordinatorAddr = makeAddr("coordinator");
    address internal merchantRecipient = makeAddr("merchantRecipient");
    address internal payer = makeAddr("payer");

    InvoiceEscrow internal escrow;
    IERC20 internal usdc;
    address internal proxy;

    function _rpcEnv() internal pure virtual returns (string memory);
    function _usdc() internal pure virtual returns (address);
    function _proxy() internal pure virtual returns (address);

    function setUp() public {
        if (!vm.envOr("RUN_FORK_TESTS", false)) vm.skip(true);
        vm.createSelectFork(vm.envString(_rpcEnv()));
        usdc = IERC20(_usdc());
        proxy = _proxy();
        escrow = new InvoiceEscrow(IPayable(payable(proxy)), coordinatorAddr, usdc, 1_000_000 * USDC_UNIT, 20);
        deal(address(usdc), payer, 100 * USDC_UNIT);
        vm.prank(payer);
        usdc.approve(address(escrow), type(uint256).max);
    }

    function _viaProxy(bytes memory payload) internal returns (bool ok) {
        bytes memory injected = abi.encodePacked(bytes4(payload), abi.encode(coordinatorAddr), _tail(payload));
        vm.prank(proxy);
        (ok,) = address(escrow).call(injected);
    }

    function _tail(bytes memory p) internal pure returns (bytes memory out) {
        out = new bytes(p.length - 36);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = p[i + 36];
        }
    }

    function _openInvoice(bytes32 id, uint256 due) internal returns (bytes32 th) {
        th = keccak256(abi.encode("terms", id));
        uint64 expiresAt = uint64(block.timestamp + 1 days);
        assertTrue(
            _viaProxy(Payloads.prepare(keccak256("prep"), id, th, 1, due, expiresAt, merchantRecipient))
        );
        assertTrue(_viaProxy(Payloads.open(keccak256("open"), id, th, 2)));
    }

    function test_tokenIdentity() public view {
        assertEq(IERC20Metadata(address(usdc)).decimals(), 6);
        assertEq(keccak256(bytes(IERC20Metadata(address(usdc)).symbol())), keccak256("USDC"));
        assertEq(address(escrow._SERVICE_PROVIDER()), proxy);
        assertEq(escrow._CALLBACK_SENDER(), coordinatorAddr);
        assertGt(proxy.code.length, 0);
    }

    function test_realUsdcDepositReleaseAndExcessRefund() public {
        bytes32 id = keccak256("inv-1");
        uint256 due = 10 * USDC_UNIT;
        bytes32 th = _openInvoice(id, due);

        uint256 payerBefore = usdc.balanceOf(payer);
        vm.prank(payer);
        bytes32 dep = escrow.deposit(id, 25 * USDC_UNIT, th);
        assertEq(usdc.balanceOf(address(escrow)), 25 * USDC_UNIT);
        assertEq(escrow.totalLiability(), 25 * USDC_UNIT);

        assertTrue(_viaProxy(Payloads.release(keccak256("rel"), id, dep, th, due)));
        assertTrue(_viaProxy(Payloads.refund(keccak256("ref"), id, dep, th, 15 * USDC_UNIT, 1)));

        assertEq(usdc.balanceOf(merchantRecipient), due, "merchant receives exactly the due amount");
        assertEq(usdc.balanceOf(payer), payerBefore - due, "payer only pays the due amount");
        assertEq(usdc.balanceOf(address(escrow)), 0);
        assertEq(escrow.totalLiability(), 0);
    }

    function test_realUsdcLoserIsRefundedInFull() public {
        bytes32 id = keccak256("inv-2");
        bytes32 th = _openInvoice(id, 10 * USDC_UNIT);
        uint256 payerBefore = usdc.balanceOf(payer);
        vm.prank(payer);
        bytes32 dep = escrow.deposit(id, 10 * USDC_UNIT, th);
        assertTrue(_viaProxy(Payloads.refund(keccak256("r"), id, dep, th, 10 * USDC_UNIT, 2)));
        assertEq(usdc.balanceOf(payer), payerBefore);
        assertEq(usdc.balanceOf(merchantRecipient), 0);
    }

    function test_callbackOnlyThroughRealProxy() public {
        bytes32 id = keccak256("inv-3");
        bytes memory p = Payloads.prepare(
            keccak256("prep"),
            id,
            keccak256("t"),
            1,
            5 * USDC_UNIT,
            uint64(block.timestamp + 1 days),
            merchantRecipient
        );
        // Called by anyone other than the real proxy, even naming the right coordinator: rejected.
        bytes memory injected = abi.encodePacked(bytes4(p), abi.encode(coordinatorAddr), _tail(p));
        (bool ok,) = address(escrow).call(injected);
        assertFalse(ok);
        // Through the real proxy address but with a different reactive identity: rejected.
        bytes memory wrong = abi.encodePacked(bytes4(p), abi.encode(makeAddr("other")), _tail(p));
        vm.prank(proxy);
        (ok,) = address(escrow).call(wrong);
        assertFalse(ok);
        // Through the real proxy with the authorised coordinator identity: accepted.
        assertTrue(_viaProxy(p));
    }

    function test_directTransferOfRealUsdcIsNotALiability() public {
        vm.prank(payer);
        usdc.transfer(address(escrow), 3 * USDC_UNIT);
        assertEq(escrow.totalLiability(), 0);
    }
}

interface IERC20Metadata {
    function decimals() external view returns (uint8);
    function symbol() external view returns (string memory);
}

contract ForkBaseSepoliaTest is ForkEscrowBase {
    function _rpcEnv() internal pure override returns (string memory) {
        return "BASE_RPC_URL";
    }

    function _usdc() internal pure override returns (address) {
        return 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    }

    function _proxy() internal pure override returns (address) {
        return 0x476F44b11F5C942c58f4c8E3d0300E5710743585;
    }
}

contract ForkUnichainSepoliaTest is ForkEscrowBase {
    function _rpcEnv() internal pure override returns (string memory) {
        return "UNICHAIN_RPC_URL";
    }

    function _usdc() internal pure override returns (address) {
        return 0x31d0220469e10c4E71834a79b1f276d740d3768F;
    }

    function _proxy() internal pure override returns (address) {
        return 0x775c9B990ADe401060B78D0e98684eEf8d2466C1;
    }
}
