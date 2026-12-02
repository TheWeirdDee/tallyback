// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

import { IInvoiceEscrow } from "../interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../libraries/InvoiceTypes.sol";
import { Payloads } from "../libraries/Payloads.sol";

/// @title InvoiceEscrow
/// @notice Chain-local USDC escrow for Tallyback invoices. It holds deposits until the Lasna
///         `InvoiceCoordinator` commits a decision and delivers it through the authenticated Reactive
///         callback proxy. Every release goes to the merchant recipient fixed at preparation; every
///         refund goes to the depositing account. No function lets any caller redirect or withdraw
///         escrowed funds.
/// @dev Trust assumptions: the callback proxy and the coordinator address are immutable and checked on
///      every callback (`onlyServiceProvider` plus `onlyCallbackSender`); the token is a fixed, verified
///      USDC whose balance deltas are checked on every movement. Native currency (gas funding for the
///      proxy) is separate from token liabilities and has no withdrawal path.
contract InvoiceEscrow is IInvoiceEscrow, AbstractCallback, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /*//////////////////////////////////////////////////////////////
                                 ERRORS
    //////////////////////////////////////////////////////////////*/

    error IntakeIsPaused();
    error NotOpen();
    error TermsMismatch();
    error InvoiceExpired();
    error BadAmount();
    error DepositCapReached();
    error LiabilityCapReached();
    error TransferDeltaMismatch();
    error UnknownInvoice();
    error UnknownDeposit();
    error UnknownOperation();
    error NotPrepared();
    error BadVersion();
    error BadArguments();
    error PayloadMismatch(bytes32 opId);
    error OutcomeConflict();
    error ReemitTooSoon(uint64 availableAt);

    /*//////////////////////////////////////////////////////////////
                               CONSTANTS
    //////////////////////////////////////////////////////////////*/

    /// @notice Minimum seconds between canonical re-emissions of the same deposit or operation result.
    uint64 public constant REEMIT_DELAY = 60;

    /// @notice Token held in escrow. Fixed at deployment.
    IERC20 public immutable TOKEN;
    /// @notice Maximum outstanding escrow liability (token base units) this escrow will accept.
    uint256 public immutable MAX_LIABILITY;
    /// @notice Maximum number of deposits accepted per invoice on this chain.
    uint32 public immutable MAX_DEPOSITS_PER_INVOICE;

    /*//////////////////////////////////////////////////////////////
                                STORAGE
    //////////////////////////////////////////////////////////////*/

    struct Local {
        bytes32 termsHash;
        uint256 due;
        address recipient;
        uint64 expiresAt;
        InvoiceTypes.LocalPhase phase;
        uint64 version;
        uint32 depositCount;
        bytes32 winnerDepositId;
    }

    struct DepositRec {
        bytes32 invoiceId;
        address payer;
        uint64 depositedAt;
        uint64 lastReemitAt;
        InvoiceTypes.LocalOutcome outcome;
        uint256 received;
        uint256 released;
        uint256 refunded;
    }

    struct OpRec {
        bytes32 invoiceId;
        bytes32 subjectId;
        bytes32 payloadHash;
        address recipient;
        uint8 kind;
        uint8 result;
        bool done;
        uint64 lastReemitAt;
        uint256 amount;
    }

    mapping(bytes32 => Local) private _local;
    mapping(bytes32 => DepositRec) private _deposits;
    mapping(bytes32 => OpRec) private _ops;

    /// @notice Sum of the remaining (unreleased, unrefunded) amount of every deposit.
    uint256 public totalLiability;
    /// @notice Monotonic deposit counter used in deposit identifiers.
    uint256 public depositNonce;
    /// @notice True when new deposits are refused. Never blocks release or refund of existing deposits.
    bool public intakePaused;
    /// @notice Latest coordinator intake epoch applied.
    uint64 public intakeEpoch;

    /*//////////////////////////////////////////////////////////////
                              CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    /// @param callbackProxy_ Reactive callback proxy of this chain.
    /// @param coordinator_ Lasna coordinator authorised to send callbacks.
    /// @param token_ Official USDC on this chain.
    /// @param maxLiability_ Cap on outstanding liability in token base units.
    /// @param maxDepositsPerInvoice_ Cap on deposits per invoice on this chain.
    constructor(
        IPayable callbackProxy_,
        address coordinator_,
        IERC20 token_,
        uint256 maxLiability_,
        uint32 maxDepositsPerInvoice_
    ) payable AbstractCallback(callbackProxy_, coordinator_) {
        if (
            address(callbackProxy_) == address(0) || coordinator_ == address(0)
                || address(token_) == address(0) || maxLiability_ == 0 || maxDepositsPerInvoice_ == 0
        ) revert BadArguments();
        TOKEN = token_;
        MAX_LIABILITY = maxLiability_;
        MAX_DEPOSITS_PER_INVOICE = maxDepositsPerInvoice_;
    }

    /*//////////////////////////////////////////////////////////////
                         PAYER ENTRY POINT
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IInvoiceEscrow
    /// @dev The payer must have approved this escrow for `amount`. Refunds always return to `msg.sender`.
    function deposit(bytes32 invoiceId, uint256 amount, bytes32 expectedTermsHash)
        external
        nonReentrant
        returns (bytes32 id)
    {
        if (intakePaused) revert IntakeIsPaused();
        Local storage l = _local[invoiceId];
        if (l.phase != InvoiceTypes.LocalPhase.Open) revert NotOpen();
        if (l.termsHash != expectedTermsHash) revert TermsMismatch();
        if (block.timestamp >= l.expiresAt) revert InvoiceExpired();
        if (amount < InvoiceTypes.MIN_DEPOSIT_AMOUNT || amount > InvoiceTypes.MAX_DEPOSIT_AMOUNT) {
            revert BadAmount();
        }
        if (l.depositCount >= MAX_DEPOSITS_PER_INVOICE) revert DepositCapReached();
        if (totalLiability + amount > MAX_LIABILITY) revert LiabilityCapReached();

        // Effects.
        l.depositCount += 1;
        uint256 nonce = ++depositNonce;
        id = InvoiceTypes.depositId(block.chainid, address(this), nonce);
        _deposits[id] = DepositRec({
            invoiceId: invoiceId,
            payer: msg.sender,
            depositedAt: uint64(block.timestamp),
            lastReemitAt: 0,
            outcome: InvoiceTypes.LocalOutcome.None,
            received: amount,
            released: 0,
            refunded: 0
        });
        totalLiability += amount;

        // Interaction: the balance delta must equal the requested amount exactly.
        uint256 beforeBal = TOKEN.balanceOf(address(this));
        TOKEN.safeTransferFrom(msg.sender, address(this), amount);
        if (TOKEN.balanceOf(address(this)) - beforeBal != amount) revert TransferDeltaMismatch();

        emit DepositReceived(invoiceId, id, msg.sender, expectedTermsHash, amount, uint64(block.timestamp));
    }

    /*//////////////////////////////////////////////////////////////
                      COORDINATOR CALLBACKS (AUTHENTICATED)
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IInvoiceEscrow
    function prepareInvoice(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 termsHash,
        uint64 version,
        uint256 due,
        uint64 expiresAt,
        address merchantRecipient
    ) external onlyServiceProvider onlyCallbackSender(reactive) {
        bytes32 ph = keccak256(
            Payloads.prepare(opId, invoiceId, termsHash, version, due, expiresAt, merchantRecipient)
        );
        if (_replay(opId, ph)) return;
        if (version != InvoiceTypes.VERSION_PREPARE) revert BadVersion();
        if (due == 0 || expiresAt == 0 || merchantRecipient == address(0) || invoiceId == bytes32(0)) {
            revert BadArguments();
        }

        Local storage l = _local[invoiceId];
        uint8 result = InvoiceTypes.RESULT_APPLIED;
        if (l.phase == InvoiceTypes.LocalPhase.None) {
            l.termsHash = termsHash;
            l.due = due;
            l.recipient = merchantRecipient;
            l.expiresAt = expiresAt;
            l.phase = InvoiceTypes.LocalPhase.Prepared;
            l.version = version;
            emit LocalPhaseChanged(invoiceId, uint8(InvoiceTypes.LocalPhase.Prepared), version);
        } else if (l.termsHash != termsHash) {
            revert TermsMismatch();
        } else if (l.phase == InvoiceTypes.LocalPhase.Closed) {
            // Late prepare after a close or tombstone: never reopen.
            result = InvoiceTypes.RESULT_STALE_IGNORED;
        }
        _record(opId, invoiceId, invoiceId, ph, InvoiceTypes.OpKind.Prepare, result, due, merchantRecipient);
    }

    /// @inheritdoc IInvoiceEscrow
    function openInvoice(address reactive, bytes32 opId, bytes32 invoiceId, bytes32 termsHash, uint64 version)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive)
    {
        bytes32 ph = keccak256(Payloads.open(opId, invoiceId, termsHash, version));
        if (_replay(opId, ph)) return;
        if (version != InvoiceTypes.VERSION_OPEN) revert BadVersion();

        Local storage l = _local[invoiceId];
        if (l.phase == InvoiceTypes.LocalPhase.None) revert NotPrepared();
        if (l.termsHash != termsHash) revert TermsMismatch();

        uint8 result = InvoiceTypes.RESULT_APPLIED;
        if (l.phase == InvoiceTypes.LocalPhase.Closed) {
            result = InvoiceTypes.RESULT_STALE_IGNORED;
        } else if (l.phase == InvoiceTypes.LocalPhase.Prepared) {
            l.phase = InvoiceTypes.LocalPhase.Open;
            l.version = version;
            emit LocalPhaseChanged(invoiceId, uint8(InvoiceTypes.LocalPhase.Open), version);
        }
        _record(opId, invoiceId, invoiceId, ph, InvoiceTypes.OpKind.Open, result, 0, address(0));
    }

    /// @inheritdoc IInvoiceEscrow
    /// @dev A close never moves money. It only blocks new deposits and leaves a tombstone so that a late
    ///      prepare or open can never reopen the invoice.
    function closeInvoice(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 termsHash,
        uint64 version,
        uint8 reason
    ) external onlyServiceProvider onlyCallbackSender(reactive) {
        bytes32 ph = keccak256(Payloads.close(opId, invoiceId, termsHash, version, reason));
        if (_replay(opId, ph)) return;
        if (version != InvoiceTypes.VERSION_CLOSE) revert BadVersion();
        if (invoiceId == bytes32(0)) revert BadArguments();

        Local storage l = _local[invoiceId];
        if (l.phase == InvoiceTypes.LocalPhase.None) {
            l.termsHash = termsHash;
            l.phase = InvoiceTypes.LocalPhase.Closed;
            l.version = version;
            emit LocalPhaseChanged(invoiceId, uint8(InvoiceTypes.LocalPhase.Closed), version);
        } else {
            if (l.termsHash != termsHash) revert TermsMismatch();
            if (l.phase != InvoiceTypes.LocalPhase.Closed) {
                l.phase = InvoiceTypes.LocalPhase.Closed;
                l.version = version;
                emit LocalPhaseChanged(invoiceId, uint8(InvoiceTypes.LocalPhase.Closed), version);
            }
        }
        _record(
            opId,
            invoiceId,
            invoiceId,
            ph,
            InvoiceTypes.OpKind.Close,
            InvoiceTypes.RESULT_APPLIED,
            0,
            address(0)
        );
    }

    /// @inheritdoc IInvoiceEscrow
    /// @dev Releases exactly the invoice amount to the merchant recipient fixed at preparation.
    function executeRelease(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 depositId,
        bytes32 termsHash,
        uint256 amount
    ) external onlyServiceProvider onlyCallbackSender(reactive) nonReentrant {
        bytes32 ph = keccak256(Payloads.release(opId, invoiceId, depositId, termsHash, amount));
        if (_replay(opId, ph)) return;

        Local storage l = _local[invoiceId];
        if (l.phase == InvoiceTypes.LocalPhase.None) revert UnknownInvoice();
        if (l.termsHash != termsHash) revert TermsMismatch();
        DepositRec storage d = _deposits[depositId];
        if (d.invoiceId != invoiceId || d.received == 0) revert UnknownDeposit();
        if (amount == 0 || amount != l.due || d.received < amount || d.released != 0) revert BadAmount();
        if (d.outcome == InvoiceTypes.LocalOutcome.Loser) revert OutcomeConflict();
        if (l.winnerDepositId != bytes32(0) && l.winnerDepositId != depositId) revert OutcomeConflict();

        // Effects before the token interaction.
        d.outcome = InvoiceTypes.LocalOutcome.Winner;
        l.winnerDepositId = depositId;
        d.released = amount;
        totalLiability -= amount;
        address to = l.recipient;

        _payOut(to, amount);
        _record(
            opId,
            invoiceId,
            depositId,
            ph,
            InvoiceTypes.OpKind.Release,
            InvoiceTypes.RESULT_APPLIED,
            amount,
            to
        );
    }

    /// @inheritdoc IInvoiceEscrow
    /// @dev Losing deposits are refunded in full. A winning deposit's excess (`received - due`) is
    ///      refunded with `Reason.Winner`. Refunds always go to the depositing account.
    function executeRefund(
        address reactive,
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 depositId,
        bytes32 termsHash,
        uint256 amount,
        uint8 reason
    ) external onlyServiceProvider onlyCallbackSender(reactive) nonReentrant {
        bytes32 ph = keccak256(Payloads.refund(opId, invoiceId, depositId, termsHash, amount, reason));
        if (_replay(opId, ph)) return;

        Local storage l = _local[invoiceId];
        if (l.phase == InvoiceTypes.LocalPhase.None) revert UnknownInvoice();
        if (l.termsHash != termsHash) revert TermsMismatch();
        DepositRec storage d = _deposits[depositId];
        if (d.invoiceId != invoiceId || d.received == 0) revert UnknownDeposit();
        if (reason == uint8(InvoiceTypes.Reason.None) || reason > uint8(InvoiceTypes.Reason.InvalidTerms)) {
            revert BadArguments();
        }

        if (reason == uint8(InvoiceTypes.Reason.Winner)) {
            // Excess of the winning deposit.
            if (d.outcome == InvoiceTypes.LocalOutcome.Loser) revert OutcomeConflict();
            if (l.winnerDepositId != bytes32(0) && l.winnerDepositId != depositId) revert OutcomeConflict();
            if (d.received <= l.due || amount != d.received - l.due) revert BadAmount();
            d.outcome = InvoiceTypes.LocalOutcome.Winner;
            l.winnerDepositId = depositId;
        } else {
            if (d.outcome == InvoiceTypes.LocalOutcome.Winner || l.winnerDepositId == depositId) {
                revert OutcomeConflict();
            }
            if (amount != d.received) revert BadAmount();
            d.outcome = InvoiceTypes.LocalOutcome.Loser;
        }
        if (d.released + d.refunded + amount > d.received) revert BadAmount();

        d.refunded += amount;
        totalLiability -= amount;
        address to = d.payer;

        _payOut(to, amount);
        _record(
            opId,
            invoiceId,
            depositId,
            ph,
            InvoiceTypes.OpKind.Refund,
            InvoiceTypes.RESULT_APPLIED,
            amount,
            to
        );
    }

    /// @inheritdoc IInvoiceEscrow
    /// @dev Stale epochs are acknowledged but ignored so an old pause can never reverse a newer one.
    function setIntakePaused(address reactive, bytes32 opId, bool paused, uint64 epoch)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive)
    {
        bytes32 ph = keccak256(Payloads.pauseIntake(opId, paused, epoch));
        if (_replay(opId, ph)) return;

        uint8 result = InvoiceTypes.RESULT_APPLIED;
        if (epoch <= intakeEpoch) {
            result = InvoiceTypes.RESULT_STALE_IGNORED;
        } else {
            intakePaused = paused;
            intakeEpoch = epoch;
            emit IntakePauseChanged(paused, epoch);
        }
        _record(
            opId,
            bytes32(0),
            bytes32(uint256(epoch)),
            ph,
            InvoiceTypes.OpKind.PauseIntake,
            result,
            0,
            address(0)
        );
    }

    /*//////////////////////////////////////////////////////////////
                         PERMISSIONLESS RECOVERY
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IInvoiceEscrow
    /// @dev Emits the identical stored `DepositReceived` record. Moves no tokens and creates no deposit.
    function reemitDeposit(bytes32 depositId) external {
        DepositRec storage d = _deposits[depositId];
        if (d.received == 0) revert UnknownDeposit();
        uint64 availableAt = d.lastReemitAt + REEMIT_DELAY;
        if (d.lastReemitAt != 0 && block.timestamp < availableAt) revert ReemitTooSoon(availableAt);
        d.lastReemitAt = uint64(block.timestamp);
        emit DepositReceived(
            d.invoiceId, depositId, d.payer, _local[d.invoiceId].termsHash, d.received, d.depositedAt
        );
    }

    /// @inheritdoc IInvoiceEscrow
    /// @dev Re-emits the stored application result so the coordinator can observe a missed ACK.
    function reemitOperationResult(bytes32 opId) external {
        OpRec storage o = _ops[opId];
        if (!o.done) revert UnknownOperation();
        uint64 availableAt = o.lastReemitAt + REEMIT_DELAY;
        if (o.lastReemitAt != 0 && block.timestamp < availableAt) revert ReemitTooSoon(availableAt);
        o.lastReemitAt = uint64(block.timestamp);
        _emitApplied(opId, o);
    }

    /// @inheritdoc IInvoiceEscrow
    /// @notice Settles any debt owed to the callback proxy from this contract's native balance.
    function coverDebt() external {
        _coverDebt();
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IInvoiceEscrow
    function getLocalInvoice(bytes32 id) external view returns (LocalInvoiceView memory v) {
        Local storage l = _local[id];
        v = LocalInvoiceView({
            termsHash: l.termsHash,
            due: l.due,
            recipient: l.recipient,
            expiresAt: l.expiresAt,
            phase: l.phase,
            version: l.version,
            winnerDepositId: l.winnerDepositId,
            depositCount: l.depositCount
        });
    }

    /// @inheritdoc IInvoiceEscrow
    function getDeposit(bytes32 id) external view returns (DepositView memory v) {
        DepositRec storage d = _deposits[id];
        v = DepositView({
            invoiceId: d.invoiceId,
            payer: d.payer,
            refundRecipient: d.payer,
            received: d.received,
            released: d.released,
            refunded: d.refunded,
            depositedAt: d.depositedAt,
            outcome: d.outcome
        });
    }

    /// @inheritdoc IInvoiceEscrow
    function getOperationResult(bytes32 opId) external view returns (OperationResult memory v) {
        OpRec storage o = _ops[opId];
        v = OperationResult({
            invoiceId: o.invoiceId,
            subjectId: o.subjectId,
            payloadHash: o.payloadHash,
            kind: o.kind,
            result: o.result,
            amount: o.amount,
            recipient: o.recipient,
            done: o.done
        });
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNALS
    //////////////////////////////////////////////////////////////*/

    /// @dev Returns true when `opId` was already applied with the same payload (and re-emits the result
    ///      without touching state). Reverts when the same id is reused with a different payload.
    function _replay(bytes32 opId, bytes32 payloadHash) private returns (bool) {
        OpRec storage o = _ops[opId];
        if (!o.done) return false;
        if (o.payloadHash != payloadHash) revert PayloadMismatch(opId);
        _emitApplied(opId, o);
        emit OperationAcknowledged(opId, o.result);
        return true;
    }

    function _record(
        bytes32 opId,
        bytes32 invoiceId,
        bytes32 subjectId,
        bytes32 payloadHash,
        InvoiceTypes.OpKind kind,
        uint8 result,
        uint256 amount,
        address recipient
    ) private {
        OpRec storage o = _ops[opId];
        o.invoiceId = invoiceId;
        o.subjectId = subjectId;
        o.payloadHash = payloadHash;
        o.recipient = recipient;
        o.kind = uint8(kind);
        o.result = result;
        o.done = true;
        o.amount = amount;
        _emitApplied(opId, o);
    }

    function _emitApplied(bytes32 opId, OpRec storage o) private {
        emit OperationApplied(
            opId, o.invoiceId, o.kind, o.subjectId, o.payloadHash, o.result, o.amount, o.recipient
        );
    }

    function _payOut(address to, uint256 amount) private {
        uint256 selfBefore = TOKEN.balanceOf(address(this));
        uint256 toBefore = TOKEN.balanceOf(to);
        TOKEN.safeTransfer(to, amount);
        if (selfBefore - TOKEN.balanceOf(address(this)) != amount || TOKEN.balanceOf(to) - toBefore != amount)
        {
            revert TransferDeltaMismatch();
        }
    }
}
