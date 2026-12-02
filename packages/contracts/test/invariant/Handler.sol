// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Harness } from "../Harness.sol";
import { InvoiceCoordinator } from "../../src/reactive/InvoiceCoordinator.sol";
import { InvoiceEscrow } from "../../src/escrow/InvoiceEscrow.sol";
import { IInvoiceEscrow } from "../../src/interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../../src/libraries/InvoiceTypes.sol";

/// @dev Stateful model of both escrows, the coordinator and an adversarial transport. Every action
///      is bounded and may fail harmlessly. Ghost variables record facts the invariants compare against.
contract InvariantHandler is Harness {
    struct Dep {
        bytes32 invoiceId;
        bytes32 id;
        bool onBase;
        address payer;
        uint256 amount;
    }

    address[] internal merchants;
    address[3] internal payers;
    bytes32[] public invoiceIds;
    Dep[] internal deps;
    uint256 internal saltCounter;

    mapping(bytes32 => bytes32) public ghostWinner;
    bool public winnerChanged;
    bool public phaseRegressed;
    mapping(bytes32 => uint8) internal ghostPhaseRank;
    mapping(bytes32 => uint8) internal ghostLocalRankB;
    mapping(bytes32 => uint8) internal ghostLocalRankU;
    uint256 public initialTotalB;
    uint256 public initialTotalU;

    // reachability counters (proof the handler is not vacuous)
    uint256 public nRegister;
    uint256 public nDeposit;
    uint256 public nObserve;
    uint256 public nDeliver;
    uint256 public nCancel;
    uint256 public nExpire;
    uint256 public nExpiredPhase;
    uint256 public nCancelledPhase;
    mapping(bytes32 => uint8) internal ghostPhaseRaw;
    uint256 public nReemit;
    uint256 public nCommitted;
    uint256 public nRefundsApplied;
    uint256 public nDuplicateObs;
    uint256 public nDuplicateDelivery;

    function init() external {
        setUp();
        for (uint256 i = 0; i < 4; i++) {
            merchants.push(makeAddr(string(abi.encodePacked("m", vm.toString(i)))));
        }
        payers = [alice, bob, carol];
        initialTotalB = _sumB();
        initialTotalU = _sumU();
        cronOn = false;
    }

    function _sumB() public view returns (uint256) {
        return tokB.balanceOf(alice) + tokB.balanceOf(bob) + tokB.balanceOf(carol)
            + tokB.balanceOf(address(escB)) + tokB.balanceOf(recipB);
    }

    function _sumU() public view returns (uint256) {
        return tokU.balanceOf(alice) + tokU.balanceOf(bob) + tokU.balanceOf(carol)
            + tokU.balanceOf(address(escU)) + tokU.balanceOf(recipU);
    }

    function recipientB() external view returns (address) {
        return recipB;
    }

    function recipientU() external view returns (address) {
        return recipU;
    }

    function coordinator() external view returns (InvoiceCoordinator) {
        return coord;
    }

    function escrowB() external view returns (InvoiceEscrow) {
        return escB;
    }

    function escrowU() external view returns (InvoiceEscrow) {
        return escU;
    }

    function tokenB() external view returns (address) {
        return address(tokB);
    }

    function tokenU() external view returns (address) {
        return address(tokU);
    }

    function invoiceCount() external view returns (uint256) {
        return invoiceIds.length;
    }

    function depCount() external view returns (uint256) {
        return deps.length;
    }

    function depAt(uint256 i) external view returns (Dep memory) {
        return deps[i];
    }

    // ---------------------------------------------------------------- actions

    function actRegister(uint256 a, uint256 b, uint256 c) external {
        if (invoiceIds.length >= 40) return;
        address m = merchants[a % merchants.length];
        uint256 amount = (1 + (b % 40)) * USDC;
        uint64 dur = uint64(600 + (c % 3 hours));
        uint8 mask = uint8(1 + ((a >> 8) % 3));
        InvoiceTypes.Terms memory t = InvoiceTypes.Terms({
            merchant: m,
            salt: bytes32(++saltCounter),
            amount: amount,
            expiresAt: uint64(_now()) + dur,
            chainMask: mask,
            baseRecipient: mask & 1 != 0 ? recipB : address(0),
            unichainRecipient: mask & 2 != 0 ? recipU : address(0),
            metadataHash: bytes32(0)
        });
        vm.prank(m);
        try coord.registerInvoice(t) returns (bytes32 id) {
            invoiceIds.push(id);
            nRegister++;
        } catch { }
        _check();
    }

    function actDeposit(uint256 invSeed, uint256 chainSeed, uint256 payerSeed, uint256 amountSeed) external {
        if (invoiceIds.length == 0) return;
        bytes32 id = invoiceIds[invSeed % invoiceIds.length];
        address who = payers[payerSeed % 3];
        InvoiceCoordinator.InvoiceView memory inv = coord.getInvoice(id);
        // Mix of exact, partial and over-payments.
        uint256 due = inv.terms.amount;
        uint256 kind = amountSeed % 4;
        uint256 amount = kind == 0
            ? due
            : (kind == 1
                    ? due / 2 + 1
                    : (kind == 2 ? due + (amountSeed % 20) * USDC : 1 + (amountSeed % 60) * USDC));
        bool onBase = chainSeed % 2 == 0;
        bytes32 th = inv.termsHash;
        vm.prank(who);
        if (onBase) {
            try escB.deposit(id, amount, th) returns (bytes32 dep) {
                deps.push(Dep(id, dep, true, who, amount));
                nDeposit++;
            } catch { }
        } else {
            try escU.deposit(id, amount, th) returns (bytes32 dep) {
                deps.push(Dep(id, dep, false, who, amount));
                nDeposit++;
            } catch { }
        }
        _check();
    }

    function actObserve(uint256 seed) external {
        capture();
        uint256 n = pendingObservations();
        if (n == 0) return;
        uint256 i = _pendingIndex(seed % n);
        observe(i);
        nObserve++;
        _check();
    }

    function actObserveDuplicate(uint256 seed) external {
        if (obs.length == 0) return;
        uint256 i = seed % obs.length;
        if (!obs[i].consumed) return;
        observeAgain(i);
        nDuplicateObs++;
        _check();
    }

    function actDeliver(uint256 seed) external {
        uint256 n = sys.callbackCount();
        if (n == 0) return;
        uint256 i = seed % n;
        if (i < cbCursor) nDuplicateDelivery++;
        (bool ok,) = _deliverCallback(i);
        ok;
        nDeliver++;
        _check();
    }

    function actDeliverLatest(uint256 seed) external {
        uint256 n = sys.callbackCount();
        if (n == 0) return;
        uint256 i = n - 1 - (seed % (n < 3 ? n : 3));
        _deliverCallback(i);
        nDeliver++;
        _check();
    }

    function actDropObservation(uint256 seed) external {
        capture();
        uint256 n = pendingObservations();
        if (n == 0) return;
        obs[_pendingIndex(seed % n)].consumed = true; // lost in transit
        _check();
    }

    function actReemit(uint256 seed, uint256 which) external {
        if (deps.length == 0) return;
        Dep memory d = deps[seed % deps.length];
        if (which % 2 == 0) {
            try (d.onBase ? escB : escU).reemitDeposit(d.id) {
                nReemit++;
            } catch { }
        } else if (invoiceIds.length > 0) {
            // re-emit a stored operation result when one exists for this invoice's close
            bytes32 id = d.invoiceId;
            bytes32 op = InvoiceTypes.opId(
                address(coord), id, d.onBase ? BASE_ID : UNI_ID, InvoiceTypes.OpKind.Close, id, 3
            );
            try (d.onBase ? escB : escU).reemitOperationResult(op) {
                nReemit++;
            } catch { }
        }
        _check();
    }

    function actCancel(uint256 seed) external {
        if (invoiceIds.length == 0) return;
        bytes32 id = invoiceIds[seed % invoiceIds.length];
        address m = coord.getInvoice(id).terms.merchant;
        vm.prank(m);
        try coord.cancelInvoice(id) {
            nCancel++;
        } catch { }
        _check();
    }

    function actExpire(uint256 seed) external {
        if (invoiceIds.length == 0) return;
        try coord.expireInvoice(invoiceIds[seed % invoiceIds.length]) {
            nExpire++;
        } catch { }
        _check();
    }

    function actWarp(uint256 dt) external {
        vm.warp(_now() + 1 + (dt % 15 minutes));
        _check();
    }

    function actCron() external {
        _runCron();
        _check();
    }

    function actProcessDue(uint16 jobs) external {
        coord.processDue(jobs);
        _check();
    }

    function actRetry(uint256 seed) external {
        uint256 n = sys.callbackCount();
        if (n == 0) return;
        // retry an operation referenced by a known deposit decision
        if (deps.length == 0) return;
        Dep memory d = deps[seed % deps.length];
        InvoiceCoordinator.DecisionView memory dv = coord.getDepositDecision(d.id);
        bytes32 op = dv.releaseOpId != bytes32(0) && seed % 2 == 0 ? dv.releaseOpId : dv.refundOpId;
        if (op == bytes32(0)) return;
        vm.prank(d.payer);
        try coord.retryOperation(op) { } catch { }
        _check();
    }

    function actPause(uint256 seed) external {
        vm.prank(operator);
        try coord.setIntakePaused(seed % 2 == 0) { } catch { }
        _check();
    }

    /// @dev Honest, complete transport round: everything observed, everything delivered.
    function actPump() external {
        for (uint256 round = 0; round < 6; round++) {
            capture();
            observeAll();
            _runCron();
            deliverAllPending();
        }
        _check();
    }

    // ---------------------------------------------------------------- ghost bookkeeping

    function _check() internal {
        for (uint256 i = 0; i < invoiceIds.length; i++) {
            bytes32 id = invoiceIds[i];
            InvoiceCoordinator.InvoiceView memory v = coord.getInvoice(id);
            bytes32 w = ghostWinner[id];
            if (w != bytes32(0) && v.winnerDepositId != w) winnerChanged = true;
            if (w == bytes32(0) && v.winnerDepositId != bytes32(0)) {
                ghostWinner[id] = v.winnerDepositId;
                nCommitted++;
            }
            uint8 raw = uint8(v.phase);
            if (raw != ghostPhaseRaw[id]) {
                if (raw == uint8(InvoiceTypes.InvoicePhase.Expired)) nExpiredPhase++;
                if (raw == uint8(InvoiceTypes.InvoicePhase.Cancelled)) nCancelledPhase++;
                ghostPhaseRaw[id] = raw;
            }
            // phases only move forward: Preparing(1) -> Open(2) -> {Committed,Expired,Cancelled}
            uint8 rank = _rank(v.phase);
            if (rank < ghostPhaseRank[id]) phaseRegressed = true;
            ghostPhaseRank[id] = rank;
            // local phases never reopen
            uint8 lb = uint8(escB.getLocalInvoice(id).phase);
            uint8 lu = uint8(escU.getLocalInvoice(id).phase);
            if (ghostLocalRankB[id] == uint8(InvoiceTypes.LocalPhase.Closed) && lb != ghostLocalRankB[id]) {
                phaseRegressed = true;
            }
            if (ghostLocalRankU[id] == uint8(InvoiceTypes.LocalPhase.Closed) && lu != ghostLocalRankU[id]) {
                phaseRegressed = true;
            }
            ghostLocalRankB[id] = lb;
            ghostLocalRankU[id] = lu;
        }
    }

    function _rank(InvoiceTypes.InvoicePhase p) internal pure returns (uint8) {
        if (p == InvoiceTypes.InvoicePhase.Preparing) return 1;
        if (p == InvoiceTypes.InvoicePhase.Open) return 2;
        return 3;
    }
}
