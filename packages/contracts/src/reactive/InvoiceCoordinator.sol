// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";

import { IInvoiceEscrow } from "../interfaces/IInvoiceEscrow.sol";
import { InvoiceTypes } from "../libraries/InvoiceTypes.sol";
import { Payloads } from "../libraries/Payloads.sol";
import { WorkQueue } from "../libraries/WorkQueue.sol";

/// @title InvoiceCoordinator
/// @notice Reactive Lasna contract that is the single decision authority for Tallyback invoices.
///         It observes `DepositReceived` and `OperationApplied` events from the configured escrows,
///         commits at most one winning deposit per invoice, stores every decision and its immutable
///         operations before requesting callbacks, and delivers them through Reactive Omni. No server,
///         operator or administrator can choose a winner, change a recipient or amount, or move funds.
/// @dev Winner semantics: the first qualifying `DepositReceived` that this contract processes. This is
///      the order committed on Lasna, not a proof of the earliest real-time or earliest chain-timestamp
///      deposit. All deadlines use `block.timestamp`; cron events are only wakeups.
contract InvoiceCoordinator is AbstractReactive, Ownable2Step, ReentrancyGuard {
    using WorkQueue for WorkQueue.Heap;

    /*//////////////////////////////////////////////////////////////
                                 ERRORS
    //////////////////////////////////////////////////////////////*/

    error NotOperator();
    error RegistryAlreadyConfigured();
    error RegistryNotConfigured();
    error RegistryNotFrozen();
    error RegistryFrozen();
    error BadArguments();
    error IntakeIsPaused();
    error NotMerchant();
    error InvalidTerms(uint8 code);
    error ActiveInvoiceCapReached();
    error RegistrationRateLimited();
    error AlreadyRegistered();
    error UnknownInvoice();
    error UnknownOperation();
    error AlreadyCommitted();
    error NotCancellable();
    error NotExpirable();
    error NotDue(uint64 eligibleAt);
    error NotRetryable();
    error NotAuthorizedToRetry();
    error RetryCooldown(uint64 availableAt);
    error ManualBudgetExhausted();
    error NoChange();

    /*//////////////////////////////////////////////////////////////
                                 EVENTS
    //////////////////////////////////////////////////////////////*/

    event InvoiceRegistered(
        bytes32 indexed invoiceId,
        address indexed merchant,
        bytes32 termsHash,
        uint256 amount,
        uint64 expiresAt,
        uint8 chainMask
    );
    event InvoicePhaseChanged(bytes32 indexed invoiceId, uint8 phase, uint64 version);
    event DepositDecided(
        bytes32 indexed invoiceId,
        bytes32 indexed depositId,
        uint256 indexed originChainId,
        uint8 decision,
        uint8 reason,
        uint256 releaseAmount,
        uint256 refundAmount,
        bytes32 releaseOpId,
        bytes32 refundOpId,
        bytes32 originTxHash,
        uint256 originLogIndex
    );
    event OperationCreated(
        bytes32 indexed opId,
        bytes32 indexed invoiceId,
        uint8 indexed kind,
        uint256 destinationChain,
        bytes32 subjectId,
        bytes32 payloadHash,
        uint64 version
    );
    event OperationRequested(bytes32 indexed opId, uint32 attempt, uint64 requestedAt);
    event OperationRequestFailed(bytes32 indexed opId, uint32 attempt, bytes32 errorHash);
    event OperationAcknowledged(bytes32 indexed opId, uint8 result);
    event OperationNeedsAttention(bytes32 indexed opId, uint32 attempts);
    event OperationSuperseded(bytes32 indexed opId);
    event IntakePauseChanged(bool paused, uint64 epoch);
    event DepositReplayObserved(bytes32 indexed depositId, bytes32 originTxHash, uint256 originLogIndex);
    event IncidentFlagged(uint8 indexed code, bytes32 indexed ref);
    event MalformedLogIgnored(uint256 indexed chainId, bytes32 txHash, uint256 logIndex);
    event RegistryConfigured(
        address baseEscrow, address unichainEscrow, address baseToken, address unichainToken
    );
    event RegistryFrozenAndSubscribed(uint256 cronTopic);
    event CallbackGasChanged(uint8 indexed kind, uint64 gasLimit);
    event OperatorChanged(address indexed operator);
    event RetryBudgetGranted(bytes32 indexed opId, address indexed by);

    /*//////////////////////////////////////////////////////////////
                               CONSTANTS
    //////////////////////////////////////////////////////////////*/

    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON10_TOPIC =
        0x04463f7c1651e6b9774d7f85c85bb94654e3c46ca79b0c16fb16d4183307b687;
    uint256 internal constant CRON100_TOPIC =
        0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;
    uint256 internal constant CRON1000_TOPIC =
        0xe20b31294d84c3661ddc8f423abb9c70310d0cf172aa2714ead78029b325e3f4;

    bytes32 internal constant DEPOSIT_RECEIVED_TOPIC =
        keccak256("DepositReceived(bytes32,bytes32,address,bytes32,uint256,uint64)");
    bytes32 internal constant OPERATION_APPLIED_TOPIC =
        keccak256("OperationApplied(bytes32,bytes32,uint8,bytes32,bytes32,uint8,uint256,address)");

    /// @dev Automated request budget per operation and backoff schedule (seconds).
    uint32 public constant MAX_AUTO_ATTEMPTS = 6;
    uint8 public constant MAX_MANUAL_ATTEMPTS = 3;
    uint64 public constant MANUAL_COOLDOWN = 60;
    uint64 public constant MANUAL_PER_USER_INTERVAL = 15 minutes;
    uint64 public constant BACKOFF_CAP = 15 minutes;

    /// @dev Bounds for per-kind callback gas limits (docs: callback minimum 100,000).
    uint64 public constant MIN_CALLBACK_GAS = 100_000;
    uint64 public constant MAX_CALLBACK_GAS = 3_000_000;

    /// @dev Jobs executed on a cron tick, upper bound for the public `processDue`, and gas headroom.
    uint16 public constant CRON_MAX_JOBS = 4;
    uint16 public constant PROCESS_DUE_CAP = 8;
    uint256 public constant GAS_RESERVE = 350_000;
    /// @dev Operations dispatched synchronously after a decision (financial operations first).
    uint8 public constant IMMEDIATE_DISPATCH = 2;
    uint256 internal constant IMMEDIATE_GAS_FLOOR = 250_000;

    /// @dev Incident codes.
    uint8 internal constant INCIDENT_CONFLICTING_DEPOSIT = 1;
    uint8 internal constant INCIDENT_UNEXPECTED_DEPOSIT = 2;
    uint8 internal constant INCIDENT_CONFLICTING_ACK = 3;

    /*//////////////////////////////////////////////////////////////
                              IMMUTABLES
    //////////////////////////////////////////////////////////////*/

    uint256 public immutable BASE_CHAIN_ID;
    uint256 public immutable UNICHAIN_CHAIN_ID;
    uint64 public immutable MIN_DURATION;
    uint64 public immutable MAX_DURATION;
    uint32 public immutable MAX_ACTIVE_INVOICES;
    uint8 public immutable MAX_REGISTRATIONS_PER_DAY;
    /// @notice Cron event topic0 used as a wakeup (Cron10, Cron100 or Cron1000).
    uint256 public immutable CRON_TOPIC;

    /*//////////////////////////////////////////////////////////////
                                STORAGE
    //////////////////////////////////////////////////////////////*/

    struct ChainCfg {
        uint256 chainId;
        address escrow;
        address token;
    }

    struct Invoice {
        InvoiceTypes.Terms terms;
        bytes32 termsHash;
        InvoiceTypes.InvoicePhase phase;
        uint64 version;
        uint8 prepareAckMask;
        uint8 openAckMask;
        uint8 acceptedChainIdx;
        bool closeStarted;
        uint64 registeredAt;
        bytes32 winnerDepositId;
    }

    struct DepositRec {
        bytes32 invoiceId;
        address payer;
        uint8 chainIdx;
        InvoiceTypes.Decision decision;
        InvoiceTypes.Reason reason;
        uint64 depositedAt;
        // Amounts are bounded by MAX_DEPOSIT_AMOUNT (1e11) so they fit in 64 bits. The data hash is
        // truncated to 128 bits: it only detects conflicting duplicate reports of the same deposit.
        uint64 amount;
        uint128 dataHash;
    }

    /// @dev Two storage slots. Versions are derived from the kind (see `_versionOf`).
    struct Op {
        bytes32 subjectId;
        uint64 amount;
        uint64 nextEligibleAt;
        uint64 lastRequestedAt;
        InvoiceTypes.OpKind kind;
        uint8 chainIdx;
        InvoiceTypes.OpState state;
        uint8 aux;
        uint8 attempts;
        uint8 manualAttempts;
    }

    struct InvoiceView {
        InvoiceTypes.Terms terms;
        bytes32 termsHash;
        InvoiceTypes.InvoicePhase phase;
        uint64 version;
        bytes32 winnerDepositId;
        uint256 acceptedChainId;
        uint8 prepareAckMask;
        uint8 openAckMask;
        uint64 registeredAt;
    }

    struct DecisionView {
        bytes32 invoiceId;
        uint256 originChainId;
        address payer;
        uint256 amount;
        uint64 depositedAt;
        InvoiceTypes.Decision decision;
        InvoiceTypes.Reason reason;
        uint256 releaseAmount;
        uint256 refundAmount;
        bytes32 releaseOpId;
        bytes32 refundOpId;
    }

    struct OperationView {
        bytes32 invoiceId;
        bytes32 subjectId;
        InvoiceTypes.OpKind kind;
        uint256 destinationChainId;
        address destination;
        uint256 amount;
        uint8 aux;
        uint64 version;
        InvoiceTypes.OpState state;
        uint32 attempts;
        uint8 manualAttempts;
        uint64 lastRequestedAt;
        uint64 nextEligibleAt;
        bytes32 payloadHash;
    }

    ChainCfg[2] private _chains;
    bool public registryConfigured;
    bool public registryFrozen;

    mapping(bytes32 => Invoice) private _invoices;
    mapping(bytes32 => DepositRec) private _deposits;
    mapping(bytes32 => Op) private _ops;
    mapping(address => mapping(uint64 => uint8)) private _registrationsPerDay;
    mapping(bytes32 => mapping(address => uint64)) private _lastManualBy;

    WorkQueue.Heap private _invoiceQueue;
    WorkQueue.Heap private _retryQueue;

    uint32 public activeInvoices;
    bool public intakePaused;
    uint64 public intakeEpoch;
    bool public incidentFlagged;
    bool public cronEnabled;
    /// @notice `block.timestamp` of the last cron wakeup processed. Health reads this to show liveness.
    uint64 public lastCronAt;
    address public operator;
    /// @notice Callback gas limit by `OpKind` index. Affects delivery only, never the payload.
    uint64[7] public callbackGas;

    /*//////////////////////////////////////////////////////////////
                              CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    struct Params {
        uint256 baseChainId;
        uint256 unichainChainId;
        uint64 minDuration;
        uint64 maxDuration;
        uint32 maxActiveInvoices;
        uint8 maxRegistrationsPerDay;
        uint256 cronTopic;
    }

    constructor(address owner_, address operator_, Params memory p) payable Ownable(owner_) {
        if (
            owner_ == address(0) || operator_ == address(0) || p.baseChainId == 0 || p.unichainChainId == 0
                || p.baseChainId == p.unichainChainId || p.minDuration == 0 || p.maxDuration < p.minDuration
                || p.maxActiveInvoices == 0 || p.maxRegistrationsPerDay == 0
        ) revert BadArguments();
        if (p.cronTopic != CRON10_TOPIC && p.cronTopic != CRON100_TOPIC && p.cronTopic != CRON1000_TOPIC) {
            revert BadArguments();
        }
        BASE_CHAIN_ID = p.baseChainId;
        UNICHAIN_CHAIN_ID = p.unichainChainId;
        MIN_DURATION = p.minDuration;
        MAX_DURATION = p.maxDuration;
        MAX_ACTIVE_INVOICES = p.maxActiveInvoices;
        MAX_REGISTRATIONS_PER_DAY = p.maxRegistrationsPerDay;
        CRON_TOPIC = p.cronTopic;
        operator = operator_;
        emit OperatorChanged(operator_);

        // The relayer sends each delivery with this limit as the whole transaction gas, and the callback
        // proxy keeps about 178k of it for itself (measured on Base and Unichain Sepolia). Each limit is
        // the escrow's measured execution gas x1.5 plus that overhead; see test/unit/CallbackGas.t.sol.
        callbackGas[uint8(InvoiceTypes.OpKind.Prepare)] = 550_000;
        callbackGas[uint8(InvoiceTypes.OpKind.Open)] = 400_000;
        callbackGas[uint8(InvoiceTypes.OpKind.Close)] = 450_000;
        callbackGas[uint8(InvoiceTypes.OpKind.Release)] = 600_000;
        callbackGas[uint8(InvoiceTypes.OpKind.Refund)] = 550_000;
        callbackGas[uint8(InvoiceTypes.OpKind.PauseIntake)] = 350_000;
    }

    modifier onlyOperator() {
        if (msg.sender != operator && msg.sender != owner()) revert NotOperator();
        _;
    }

    /*//////////////////////////////////////////////////////////////
                         REGISTRY (ONE-TIME, ADMIN)
    //////////////////////////////////////////////////////////////*/

    /// @notice Records the escrow and token on each chain. Callable once, before freezing.
    function configureRegistry(address baseEscrow, address uniEscrow, address baseToken, address uniToken)
        external
        onlyOwner
    {
        if (registryConfigured) revert RegistryAlreadyConfigured();
        if (
            baseEscrow == address(0) || uniEscrow == address(0) || baseToken == address(0)
                || uniToken == address(0)
        ) revert BadArguments();
        _chains[InvoiceTypes.CHAIN_BASE] = ChainCfg(BASE_CHAIN_ID, baseEscrow, baseToken);
        _chains[InvoiceTypes.CHAIN_UNICHAIN] = ChainCfg(UNICHAIN_CHAIN_ID, uniEscrow, uniToken);
        registryConfigured = true;
        emit RegistryConfigured(baseEscrow, uniEscrow, baseToken, uniToken);
    }

    /// @notice Freezes the registry for good and creates the exact event subscriptions: both
    ///         `DepositReceived` and `OperationApplied` on each configured escrow, plus the cron wakeup.
    function freezeRegistryAndSubscribe() external onlyOwner {
        if (!registryConfigured) revert RegistryNotConfigured();
        if (registryFrozen) revert RegistryFrozen();
        registryFrozen = true;
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            ChainCfg memory c = _chains[i];
            SYSTEM.subscribe(
                c.chainId,
                c.escrow,
                uint256(DEPOSIT_RECEIVED_TOPIC),
                REACTIVE_IGNORE,
                REACTIVE_IGNORE,
                REACTIVE_IGNORE
            );
            SYSTEM.subscribe(
                c.chainId,
                c.escrow,
                uint256(OPERATION_APPLIED_TOPIC),
                REACTIVE_IGNORE,
                REACTIVE_IGNORE,
                REACTIVE_IGNORE
            );
        }
        _subscribeCron();
        cronEnabled = true;
        emit RegistryFrozenAndSubscribed(CRON_TOPIC);
    }

    function _subscribeCron() private {
        SYSTEM.subscribe(
            block.chainid, LEGACY_SYSTEM_ADDR, CRON_TOPIC, REACTIVE_IGNORE, REACTIVE_IGNORE, REACTIVE_IGNORE
        );
    }

    /// @notice Operator control for the cron wakeup. Cron bills every tick, so it can be switched off
    ///         when idle. Deadlines remain enforced by timestamp on every call and by `processDue`.
    function setCronEnabled(bool enabled) external onlyOperator {
        if (!registryFrozen) revert RegistryNotFrozen();
        if (enabled == cronEnabled) revert NoChange();
        cronEnabled = enabled;
        if (enabled) {
            _coverDebt();
            _subscribeCron();
        } else {
            SYSTEM.unsubscribe(
                block.chainid,
                LEGACY_SYSTEM_ADDR,
                CRON_TOPIC,
                REACTIVE_IGNORE,
                REACTIVE_IGNORE,
                REACTIVE_IGNORE
            );
        }
    }

    function setOperator(address newOperator) external onlyOwner {
        if (newOperator == address(0)) revert BadArguments();
        operator = newOperator;
        emit OperatorChanged(newOperator);
    }

    /// @notice Adjusts the callback gas limit for one operation kind within the verified envelope.
    function setCallbackGas(InvoiceTypes.OpKind kind, uint64 gasLimit) external onlyOperator {
        if (kind == InvoiceTypes.OpKind.None || gasLimit < MIN_CALLBACK_GAS || gasLimit > MAX_CALLBACK_GAS) {
            revert BadArguments();
        }
        callbackGas[uint8(kind)] = gasLimit;
        emit CallbackGasChanged(uint8(kind), gasLimit);
    }

    /*//////////////////////////////////////////////////////////////
                           MERCHANT ENTRY POINTS
    //////////////////////////////////////////////////////////////*/

    /// @notice Registers an invoice. Only the merchant account itself can register. Starts the
    ///         two-step PREPARE then OPEN activation on every selected chain.
    function registerInvoice(InvoiceTypes.Terms calldata t) external nonReentrant returns (bytes32 id) {
        if (!registryFrozen) revert RegistryNotFrozen();
        if (intakePaused) revert IntakeIsPaused();
        if (msg.sender != t.merchant) revert NotMerchant();
        _validateTerms(t);
        if (activeInvoices >= MAX_ACTIVE_INVOICES) revert ActiveInvoiceCapReached();

        uint64 day = uint64(block.timestamp / 1 days);
        uint8 used = _registrationsPerDay[t.merchant][day];
        if (used >= MAX_REGISTRATIONS_PER_DAY) revert RegistrationRateLimited();
        _registrationsPerDay[t.merchant][day] = used + 1;

        id = InvoiceTypes.invoiceId(address(this), t.merchant, t.salt);
        Invoice storage inv = _invoices[id];
        if (inv.phase != InvoiceTypes.InvoicePhase.None) revert AlreadyRegistered();

        bytes32 th = InvoiceTypes.termsHash(
            id,
            t,
            _chains[InvoiceTypes.CHAIN_BASE].escrow,
            _chains[InvoiceTypes.CHAIN_UNICHAIN].escrow,
            _chains[InvoiceTypes.CHAIN_BASE].token,
            _chains[InvoiceTypes.CHAIN_UNICHAIN].token
        );
        inv.terms = t;
        inv.termsHash = th;
        inv.phase = InvoiceTypes.InvoicePhase.Preparing;
        inv.version = InvoiceTypes.VERSION_PREPARE;
        inv.registeredAt = uint64(block.timestamp);
        activeInvoices += 1;
        _invoiceQueue.push(t.expiresAt, id);

        emit InvoiceRegistered(id, t.merchant, th, t.amount, t.expiresAt, t.chainMask);
        emit InvoicePhaseChanged(id, uint8(InvoiceTypes.InvoicePhase.Preparing), InvoiceTypes.VERSION_PREPARE);

        uint8 budget = IMMEDIATE_DISPATCH;
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            if (t.chainMask & (uint8(1) << i) == 0) continue;
            bytes32 opId = _createOp(InvoiceTypes.OpKind.Prepare, i, id, 0, 0, InvoiceTypes.VERSION_PREPARE);
            if (budget > 0) {
                budget -= 1;
                _dispatch(opId);
            } else {
                _queue(opId);
            }
        }
    }

    /// @notice Cancels an unpaid invoice. Effective only if the coordinator processes it before a
    ///         winning deposit is committed. A committed invoice cannot be cancelled.
    function cancelInvoice(bytes32 invoiceId) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.phase == InvoiceTypes.InvoicePhase.None) revert UnknownInvoice();
        if (msg.sender != inv.terms.merchant) revert NotMerchant();
        if (inv.phase == InvoiceTypes.InvoicePhase.Committed) revert AlreadyCommitted();
        if (!_isLive(inv.phase)) revert NotCancellable();
        if (block.timestamp >= inv.terms.expiresAt) {
            _terminate(invoiceId, inv, InvoiceTypes.InvoicePhase.Expired, true);
            return;
        }
        _terminate(invoiceId, inv, InvoiceTypes.InvoicePhase.Cancelled, true);
    }

    /// @notice Permissionless: moves a due invoice to EXPIRED. Reverts if it is not yet due.
    function expireInvoice(bytes32 invoiceId) external nonReentrant {
        Invoice storage inv = _invoices[invoiceId];
        if (inv.phase == InvoiceTypes.InvoicePhase.None) revert UnknownInvoice();
        if (!_isLive(inv.phase) || block.timestamp < inv.terms.expiresAt) revert NotExpirable();
        _terminate(invoiceId, inv, InvoiceTypes.InvoicePhase.Expired, true);
    }

    /*//////////////////////////////////////////////////////////////
                          REACTIVE ENTRY POINT
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IReactive
    /// @dev System-only. Unknown logs fall through without reverting. Known logs are validated strictly
    ///      by chain, emitter, topic0, opCode and data length. Nothing here transfers tokens; it only
    ///      records decisions and requests authenticated callbacks.
    function react(LogRecord calldata log_) external override onlySystem {
        if (log_.contractAddress == LEGACY_SYSTEM_ADDR) {
            if (log_.chainId == block.chainid && log_.topic0 == CRON_TOPIC) {
                lastCronAt = uint64(block.timestamp);
                _processDue(CRON_MAX_JOBS);
            }
            return;
        }
        if (!registryFrozen) return;

        (bool known, uint8 idx) = _chainOf(log_.chainId, log_.contractAddress);
        if (!known) return;

        if (log_.topic0 == uint256(DEPOSIT_RECEIVED_TOPIC)) {
            _onDeposit(idx, log_);
        } else if (log_.topic0 == uint256(OPERATION_APPLIED_TOPIC)) {
            _onAck(idx, log_);
        }
    }

    /*//////////////////////////////////////////////////////////////
                               DEPOSITS
    //////////////////////////////////////////////////////////////*/

    struct Obs {
        bytes32 invoiceId;
        bytes32 depositId;
        uint8 idx;
        address payer;
        bytes32 termsHash;
        uint256 amount;
        uint64 depositedAt;
        bytes32 txHash;
        uint256 logIndex;
    }

    function _onDeposit(uint8 idx, LogRecord calldata log_) private {
        if (log_.opCode != 4 || log_.data.length != 96 || log_.topic3 > type(uint160).max) {
            emit MalformedLogIgnored(log_.chainId, bytes32(log_.txHash), log_.logIndex);
            return;
        }
        (bytes32 th, uint256 amount, uint256 at) = abi.decode(log_.data, (bytes32, uint256, uint256));
        if (
            at > type(uint64).max || amount < InvoiceTypes.MIN_DEPOSIT_AMOUNT
                || amount > InvoiceTypes.MAX_DEPOSIT_AMOUNT
        ) {
            emit MalformedLogIgnored(log_.chainId, bytes32(log_.txHash), log_.logIndex);
            return;
        }
        Obs memory o = Obs({
            invoiceId: bytes32(log_.topic1),
            depositId: bytes32(log_.topic2),
            idx: idx,
            payer: address(uint160(log_.topic3)),
            termsHash: th,
            amount: amount,
            // forge-lint: disable-next-line(unsafe-typecast)
            depositedAt: uint64(at),
            txHash: bytes32(log_.txHash),
            logIndex: log_.logIndex
        });
        _decide(o);
    }

    function _decide(Obs memory o) private {
        bytes32 dataHash = keccak256(
            abi.encode(o.invoiceId, o.depositId, o.idx, o.payer, o.termsHash, o.amount, o.depositedAt)
        );
        DepositRec storage d = _deposits[o.depositId];
        if (d.amount != 0) {
            // Logical duplicate: never change the stored decision.
            if (d.dataHash != uint128(uint256(dataHash))) {
                _flagIncident(INCIDENT_CONFLICTING_DEPOSIT, o.depositId);
            } else {
                emit DepositReplayObserved(o.depositId, o.txHash, o.logIndex);
            }
            return;
        }

        Invoice storage inv = _invoices[o.invoiceId];
        if (
            inv.phase == InvoiceTypes.InvoicePhase.None || inv.termsHash != o.termsHash
                || inv.terms.chainMask & (uint8(1) << o.idx) == 0 || o.payer == address(0)
        ) {
            // A trusted escrow reported a deposit that does not match any registered invoice.
            _flagIncident(INCIDENT_UNEXPECTED_DEPOSIT, o.depositId);
            return;
        }

        // Lazy deadline enforcement: a due invoice is closed before this deposit is judged.
        if (_isLive(inv.phase) && block.timestamp >= inv.terms.expiresAt) {
            _terminate(o.invoiceId, inv, InvoiceTypes.InvoicePhase.Expired, true);
        }

        InvoiceTypes.InvoicePhase phase = inv.phase;
        if (phase == InvoiceTypes.InvoicePhase.Preparing) {
            // Impossible in the valid protocol (escrows only open after every prepare ACK). Quarantine.
            _flagIncident(INCIDENT_UNEXPECTED_DEPOSIT, o.depositId);
            return;
        }

        d.invoiceId = o.invoiceId;
        d.payer = o.payer;
        d.chainIdx = o.idx;
        d.depositedAt = o.depositedAt;
        d.amount = uint64(o.amount);
        d.dataHash = uint128(uint256(dataHash));

        uint256 due = inv.terms.amount;
        InvoiceTypes.Reason reason;
        if (phase == InvoiceTypes.InvoicePhase.Open) {
            if (o.depositedAt >= inv.terms.expiresAt) {
                reason = InvoiceTypes.Reason.Expired;
            } else if (o.amount < due) {
                reason = InvoiceTypes.Reason.Underpaid;
            } else {
                reason = InvoiceTypes.Reason.Winner;
            }
        } else if (phase == InvoiceTypes.InvoicePhase.Committed) {
            reason = InvoiceTypes.Reason.Duplicate;
        } else if (phase == InvoiceTypes.InvoicePhase.Expired) {
            reason = InvoiceTypes.Reason.Expired;
        } else {
            reason = InvoiceTypes.Reason.Cancelled;
        }

        Decided memory e;
        e.invoiceId = o.invoiceId;
        e.depositId = o.depositId;
        e.originChainId = _chains[o.idx].chainId;
        e.txHash = o.txHash;
        e.logIndex = o.logIndex;
        if (reason == InvoiceTypes.Reason.Winner) {
            d.decision = InvoiceTypes.Decision.Accept;
            d.reason = InvoiceTypes.Reason.Winner;
            e.releaseAmount = due;
            e.refundAmount = o.amount - due;
            inv.winnerDepositId = o.depositId;
            inv.acceptedChainIdx = o.idx;
            e.releaseOp = _createOp(InvoiceTypes.OpKind.Release, o.idx, o.depositId, due, 0, 1);
            if (e.refundAmount > 0) {
                e.refundOp = _createOp(
                    InvoiceTypes.OpKind.Refund,
                    o.idx,
                    o.depositId,
                    e.refundAmount,
                    uint8(InvoiceTypes.Reason.Winner),
                    1
                );
            }
            // Decision is stored before any callback is requested.
            _terminate(o.invoiceId, inv, InvoiceTypes.InvoicePhase.Committed, true);
        } else {
            d.decision = InvoiceTypes.Decision.Refund;
            d.reason = reason;
            e.refundAmount = o.amount;
            e.refundOp = _createOp(InvoiceTypes.OpKind.Refund, o.idx, o.depositId, o.amount, uint8(reason), 1);
        }
        e.decision = uint8(d.decision);
        e.reason = uint8(d.reason);
        _emitDecided(e);

        // Bounded immediate dispatch, financial operations first. Anything left stays queued for cron.
        uint8 budget = IMMEDIATE_DISPATCH;
        if (e.releaseOp != bytes32(0)) budget = _dispatchOrQueue(e.releaseOp, budget);
        if (e.refundOp != bytes32(0)) _dispatchOrQueue(e.refundOp, budget);
    }

    /// @dev Dispatches now while budget and gas allow, otherwise defers to the next cron tick.
    function _dispatchOrQueue(bytes32 id, uint8 budget) private returns (uint8) {
        if (budget > 0 && gasleft() > IMMEDIATE_GAS_FLOOR) {
            _dispatch(id);
            return budget - 1;
        }
        _queue(id);
        return budget;
    }

    struct Decided {
        bytes32 invoiceId;
        bytes32 depositId;
        uint256 originChainId;
        uint8 decision;
        uint8 reason;
        uint256 releaseAmount;
        uint256 refundAmount;
        bytes32 releaseOp;
        bytes32 refundOp;
        bytes32 txHash;
        uint256 logIndex;
    }

    function _emitDecided(Decided memory e) private {
        emit DepositDecided(
            e.invoiceId,
            e.depositId,
            e.originChainId,
            e.decision,
            e.reason,
            e.releaseAmount,
            e.refundAmount,
            e.releaseOp,
            e.refundOp,
            e.txHash,
            e.logIndex
        );
    }

    /*//////////////////////////////////////////////////////////////
                           ACKNOWLEDGEMENTS
    //////////////////////////////////////////////////////////////*/

    function _onAck(uint8 idx, LogRecord calldata log_) private {
        if (log_.opCode != 4 || log_.data.length != 160 || log_.topic3 > type(uint8).max) {
            emit MalformedLogIgnored(log_.chainId, bytes32(log_.txHash), log_.logIndex);
            return;
        }
        bytes32 opId = bytes32(log_.topic1);
        Op storage op = _ops[opId];
        if (op.state == InvoiceTypes.OpState.None) {
            // Not one of our operations: nothing to apply.
            emit MalformedLogIgnored(log_.chainId, bytes32(log_.txHash), log_.logIndex);
            return;
        }
        (bytes32 subjectId, bytes32 payloadHash, uint256 result, uint256 amount, uint256 recipientRaw) =
            abi.decode(log_.data, (bytes32, bytes32, uint256, uint256, uint256));

        if (
            op.chainIdx != idx || uint256(uint8(op.kind)) != log_.topic3 || op.subjectId != subjectId
                || (result != InvoiceTypes.RESULT_APPLIED && result != InvoiceTypes.RESULT_STALE_IGNORED)
                || recipientRaw > type(uint160).max || keccak256(_payload(opId, op)) != payloadHash
                || bytes32(log_.topic2) != _invoiceOf(op)
        ) {
            _flagIncident(INCIDENT_CONFLICTING_ACK, opId);
            return;
        }
        if (op.state == InvoiceTypes.OpState.Acked) return; // duplicate ACK is idempotent

        InvoiceTypes.OpKind kind = op.kind;
        bool financial = kind == InvoiceTypes.OpKind.Release || kind == InvoiceTypes.OpKind.Refund;
        if (financial) {
            // Only an APPLIED transfer to the expected recipient with the exact amount completes a
            // financial operation.
            if (
                result != InvoiceTypes.RESULT_APPLIED || amount != op.amount
                    || address(uint160(recipientRaw)) != _expectedRecipient(op)
            ) {
                _flagIncident(INCIDENT_CONFLICTING_ACK, opId);
                return;
            }
        }

        op.state = InvoiceTypes.OpState.Acked;
        // forge-lint: disable-next-line(unsafe-typecast)
        emit OperationAcknowledged(opId, uint8(result));

        if (result != InvoiceTypes.RESULT_APPLIED) return; // stale results never count toward activation

        bytes32 invoiceId = _invoiceOf(op);
        Invoice storage inv = _invoices[invoiceId];
        if (kind == InvoiceTypes.OpKind.Prepare) {
            if (inv.phase != InvoiceTypes.InvoicePhase.Preparing) return;
            inv.prepareAckMask |= uint8(1) << idx;
            if (inv.prepareAckMask == inv.terms.chainMask) {
                if (block.timestamp >= inv.terms.expiresAt) {
                    _terminate(invoiceId, inv, InvoiceTypes.InvoicePhase.Expired, true);
                } else {
                    _openInvoice(invoiceId, inv);
                }
            }
        } else if (kind == InvoiceTypes.OpKind.Open) {
            if (
                inv.phase == InvoiceTypes.InvoicePhase.Open
                    || inv.phase == InvoiceTypes.InvoicePhase.Committed
            ) {
                inv.openAckMask |= uint8(1) << idx;
            }
        }
    }

    function _openInvoice(bytes32 invoiceId, Invoice storage inv) private {
        inv.phase = InvoiceTypes.InvoicePhase.Open;
        inv.version = InvoiceTypes.VERSION_OPEN;
        emit InvoicePhaseChanged(invoiceId, uint8(InvoiceTypes.InvoicePhase.Open), InvoiceTypes.VERSION_OPEN);
        uint8 budget = IMMEDIATE_DISPATCH;
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            if (inv.terms.chainMask & (uint8(1) << i) == 0) continue;
            bytes32 opId = _createOp(InvoiceTypes.OpKind.Open, i, invoiceId, 0, 0, InvoiceTypes.VERSION_OPEN);
            budget = _dispatchOrQueue(opId, budget);
        }
    }

    /*//////////////////////////////////////////////////////////////
                         CLOSING AND TERMINAL PHASES
    //////////////////////////////////////////////////////////////*/

    function _isLive(InvoiceTypes.InvoicePhase p) private pure returns (bool) {
        return p == InvoiceTypes.InvoicePhase.Preparing || p == InvoiceTypes.InvoicePhase.Open;
    }

    /// @dev Moves a live invoice to a terminal phase. The CLOSE operations are created lazily by
    ///      `_startClose` when the invoice queue next pops this invoice (cron or `processDue`), which
    ///      keeps the decision transaction cheap. Never touches financial operations. Pending PREPARE
    ///      and OPEN retries stop on their own because they are no longer relevant (`_isRelevant`).
    function _terminate(bytes32 invoiceId, Invoice storage inv, InvoiceTypes.InvoicePhase to, bool queueClose)
        private
    {
        inv.phase = to;
        inv.version = InvoiceTypes.VERSION_CLOSE;
        activeInvoices -= 1;
        emit InvoicePhaseChanged(invoiceId, uint8(to), InvoiceTypes.VERSION_CLOSE);
        if (queueClose) _invoiceQueue.push(uint64(block.timestamp), invoiceId);
    }

    /// @dev Creates and requests CLOSE for every selected chain, once per invoice.
    function _startClose(bytes32 invoiceId, Invoice storage inv) private {
        inv.closeStarted = true;
        InvoiceTypes.InvoicePhase p = inv.phase;
        uint8 reason = p == InvoiceTypes.InvoicePhase.Cancelled
            ? uint8(InvoiceTypes.Reason.Cancelled)
            : (p == InvoiceTypes.InvoicePhase.Expired
                    ? uint8(InvoiceTypes.Reason.Expired)
                    : uint8(InvoiceTypes.Reason.Winner));
        uint8 budget = IMMEDIATE_DISPATCH;
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            if (inv.terms.chainMask & (uint8(1) << i) == 0) continue;
            bytes32 opId =
                _createOp(InvoiceTypes.OpKind.Close, i, invoiceId, 0, reason, InvoiceTypes.VERSION_CLOSE);
            budget = _dispatchOrQueue(opId, budget);
        }
    }

    /// @dev PREPARE is only relevant while Preparing and OPEN only while Open; after a terminal phase
    ///      they are superseded instead of being requested again.
    function _isRelevant(Op storage op) private view returns (bool) {
        InvoiceTypes.OpKind k = op.kind;
        if (k != InvoiceTypes.OpKind.Prepare && k != InvoiceTypes.OpKind.Open) return true;
        InvoiceTypes.InvoicePhase p = _invoices[op.subjectId].phase;
        return k == InvoiceTypes.OpKind.Prepare
            ? p == InvoiceTypes.InvoicePhase.Preparing
            : p == InvoiceTypes.InvoicePhase.Open;
    }

    function _versionOf(Op storage op) private view returns (uint64) {
        InvoiceTypes.OpKind k = op.kind;
        if (k == InvoiceTypes.OpKind.Prepare) return InvoiceTypes.VERSION_PREPARE;
        if (k == InvoiceTypes.OpKind.Open) return InvoiceTypes.VERSION_OPEN;
        if (k == InvoiceTypes.OpKind.Close) return InvoiceTypes.VERSION_CLOSE;
        if (k == InvoiceTypes.OpKind.PauseIntake) return uint64(uint256(op.subjectId));
        return 1; // Release and Refund
    }

    /*//////////////////////////////////////////////////////////////
                         OPERATIONS AND DISPATCH
    //////////////////////////////////////////////////////////////*/

    function _createOp(
        InvoiceTypes.OpKind kind,
        uint8 idx,
        bytes32 subjectId,
        uint256 amount,
        uint8 aux,
        uint64 version
    ) private returns (bytes32 id) {
        bytes32 invoiceId = _subjectInvoice(kind, subjectId);
        uint256 destination = _chainId(idx);
        id = InvoiceTypes.opId(address(this), invoiceId, destination, kind, subjectId, version);
        Op storage op = _ops[id];
        if (op.state != InvoiceTypes.OpState.None) return id; // content is immutable once stored
        if (amount > type(uint64).max) revert BadArguments();
        // forge-lint: disable-start(unsafe-typecast)
        op.subjectId = subjectId;
        op.amount = uint64(amount);
        op.kind = kind;
        op.chainIdx = idx;
        op.state = InvoiceTypes.OpState.Queued;
        op.aux = aux;
        op.nextEligibleAt = uint64(block.timestamp);
        // forge-lint: disable-end(unsafe-typecast)
        emit OperationCreated(
            id, invoiceId, uint8(kind), destination, subjectId, keccak256(_payload(id, op)), version
        );
    }

    function _chainId(uint8 idx) private view returns (uint256) {
        return idx == InvoiceTypes.CHAIN_BASE ? BASE_CHAIN_ID : UNICHAIN_CHAIN_ID;
    }

    /// @dev Defers a freshly created operation to the durable retry queue, eligible immediately.
    function _queue(bytes32 id) private {
        _retryQueue.push(_ops[id].nextEligibleAt, id);
    }

    function _subjectInvoice(InvoiceTypes.OpKind kind, bytes32 subjectId) private view returns (bytes32) {
        if (kind == InvoiceTypes.OpKind.Release || kind == InvoiceTypes.OpKind.Refund) {
            return _deposits[subjectId].invoiceId;
        }
        if (kind == InvoiceTypes.OpKind.PauseIntake) return bytes32(0);
        return subjectId;
    }

    function _invoiceOf(Op storage op) private view returns (bytes32) {
        return _subjectInvoice(op.kind, op.subjectId);
    }

    function _expectedRecipient(Op storage op) private view returns (address) {
        if (op.kind == InvoiceTypes.OpKind.Release) {
            Invoice storage inv = _invoices[_deposits[op.subjectId].invoiceId];
            return _recipientFor(inv, op.chainIdx);
        }
        return _deposits[op.subjectId].payer;
    }

    function _recipientFor(Invoice storage inv, uint8 idx) private view returns (address) {
        return idx == InvoiceTypes.CHAIN_BASE ? inv.terms.baseRecipient : inv.terms.unichainRecipient;
    }

    /// @dev Rebuilds the canonical callback calldata from immutable stored fields.
    function _payload(bytes32 id, Op storage op) private view returns (bytes memory) {
        InvoiceTypes.OpKind k = op.kind;
        if (k == InvoiceTypes.OpKind.PauseIntake) {
            return Payloads.pauseIntake(id, op.aux == 1, _versionOf(op));
        }
        bytes32 invoiceId = _subjectInvoice(k, op.subjectId);
        Invoice storage inv = _invoices[invoiceId];
        bytes32 th = inv.termsHash;
        if (k == InvoiceTypes.OpKind.Prepare) {
            return Payloads.prepare(
                id,
                invoiceId,
                th,
                InvoiceTypes.VERSION_PREPARE,
                inv.terms.amount,
                inv.terms.expiresAt,
                _recipientFor(inv, op.chainIdx)
            );
        }
        if (k == InvoiceTypes.OpKind.Open) {
            return Payloads.open(id, invoiceId, th, InvoiceTypes.VERSION_OPEN);
        }
        if (k == InvoiceTypes.OpKind.Close) {
            return Payloads.close(id, invoiceId, th, InvoiceTypes.VERSION_CLOSE, op.aux);
        }
        if (k == InvoiceTypes.OpKind.Release) {
            return Payloads.release(id, invoiceId, op.subjectId, th, op.amount);
        }
        return Payloads.refund(id, invoiceId, op.subjectId, th, op.amount, op.aux);
    }

    function _backoff(uint32 attempt) private pure returns (uint64) {
        // 30, 60, 120, 240, 480, then capped at 15 minutes.
        if (attempt == 0) return 30;
        uint256 d = uint256(30) << (attempt - 1);
        return d > BACKOFF_CAP ? BACKOFF_CAP : uint64(d);
    }

    /// @dev Requests the callback and schedules the next eligibility. A rejected request is recorded
    ///      and retried later; it never reverts the surrounding decision.
    function _dispatch(bytes32 id) private {
        Op storage op = _ops[id];
        InvoiceTypes.OpState st = op.state;
        if (st != InvoiceTypes.OpState.Queued && st != InvoiceTypes.OpState.Requested) return;
        if (!_isRelevant(op)) {
            op.state = InvoiceTypes.OpState.Superseded;
            emit OperationSuperseded(id);
            return;
        }

        uint8 attempt = op.attempts + 1;
        op.attempts = attempt;
        uint64 nowTs = uint64(block.timestamp);
        op.lastRequestedAt = nowTs;
        uint64 next = nowTs + _backoff(attempt);
        op.nextEligibleAt = next;
        _retryQueue.push(next, id);

        // Effects before the interaction: mark requested, roll back to Queued if the request is refused.
        op.state = InvoiceTypes.OpState.Requested;
        uint8 idx = op.chainIdx;
        try SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: _chainId(idx),
                recipient: _chains[idx].escrow,
                gasLimit: callbackGas[uint8(op.kind)],
                payload: _payload(id, op)
            })
        ) {
            emit OperationRequested(id, attempt, nowTs);
        } catch (bytes memory err) {
            op.state = st;
            emit OperationRequestFailed(id, attempt, keccak256(err));
        }
    }

    /*//////////////////////////////////////////////////////////////
                         DUE WORK AND RETRIES
    //////////////////////////////////////////////////////////////*/

    /// @notice Executes due expiries and due retries, alternating between the two queues. Bounded by
    ///         `maxJobs` (capped) and by remaining gas; takes no arbitrary parameters.
    function processDue(uint16 maxJobs) external nonReentrant {
        _processDue(maxJobs > PROCESS_DUE_CAP ? PROCESS_DUE_CAP : maxJobs);
    }

    function _processDue(uint16 maxJobs) private {
        if (!registryFrozen) return;
        bool invoiceFirst = true;
        uint16 jobs = 0;
        // Stale entries (acknowledged, superseded or rescheduled) cost little and are not counted as
        // jobs, but total pops are bounded so a tick can never loop without limit.
        uint16 pops = 0;
        uint16 maxPops = maxJobs * 4;
        while (jobs < maxJobs && pops < maxPops && gasleft() > GAS_RESERVE) {
            (bool did, bool real) = invoiceFirst ? _popInvoice() : _popRetry();
            if (!did) (did, real) = invoiceFirst ? _popRetry() : _popInvoice();
            if (!did) break;
            pops++;
            if (real) {
                jobs++;
                invoiceFirst = !invoiceFirst;
            }
        }
    }

    /// @dev Pops the invoice queue. Live invoices whose deadline has arrived are expired and closed;
    ///      terminal invoices whose CLOSE has not been requested yet get it now.
    /// @return did an entry was popped; real the pop did actual work (not a stale entry).
    function _popInvoice() private returns (bool did, bool real) {
        if (_invoiceQueue.length() == 0) return (false, false);
        (uint64 key, bytes32 id) = _invoiceQueue.peek();
        if (key > block.timestamp) return (false, false);
        (uint64 poppedKey, bytes32 poppedId) = _invoiceQueue.pop();
        assert(poppedKey == key && poppedId == id);
        Invoice storage inv = _invoices[id];
        InvoiceTypes.InvoicePhase p = inv.phase;
        if (_isLive(p)) {
            if (block.timestamp < inv.terms.expiresAt) return (true, false);
            _terminate(id, inv, InvoiceTypes.InvoicePhase.Expired, false);
            _startClose(id, inv);
            return (true, true);
        }
        if (p != InvoiceTypes.InvoicePhase.None && !inv.closeStarted) {
            _startClose(id, inv);
            return (true, true);
        }
        return (true, false);
    }

    function _popRetry() private returns (bool did, bool real) {
        if (_retryQueue.length() == 0) return (false, false);
        (uint64 key, bytes32 id) = _retryQueue.peek();
        if (key > block.timestamp) return (false, false);
        (uint64 poppedKey, bytes32 poppedId) = _retryQueue.pop();
        assert(poppedKey == key && poppedId == id);
        Op storage op = _ops[id];
        InvoiceTypes.OpState st = op.state;
        if (
            (st != InvoiceTypes.OpState.Queued && st != InvoiceTypes.OpState.Requested)
                || op.nextEligibleAt != key
        ) {
            return (true, false); // stale entry: acknowledged, superseded or rescheduled
        }
        if (!_isRelevant(op)) {
            op.state = InvoiceTypes.OpState.Superseded;
            emit OperationSuperseded(id);
            return (true, false);
        }
        if (op.attempts >= MAX_AUTO_ATTEMPTS) {
            op.state = InvoiceTypes.OpState.NeedsAttention;
            emit OperationNeedsAttention(id, op.attempts);
            return (true, true);
        }
        _dispatch(id);
        return (true, true);
    }

    /// @notice Requests delivery of a recorded operation again with the original immutable payload.
    ///         While automated retries are active any caller may trigger a due request. After the
    ///         automated budget is spent, only the invoice merchant, the depositing account or the
    ///         operator may retry, subject to cooldowns and a manual budget.
    function retryOperation(bytes32 opId) external nonReentrant {
        Op storage op = _ops[opId];
        InvoiceTypes.OpState st = op.state;
        if (st == InvoiceTypes.OpState.None) revert UnknownOperation();
        if (st == InvoiceTypes.OpState.Acked || st == InvoiceTypes.OpState.Superseded || !_isRelevant(op)) {
            revert NotRetryable();
        }

        if (st != InvoiceTypes.OpState.NeedsAttention) {
            if (block.timestamp < op.nextEligibleAt) revert NotDue(op.nextEligibleAt);
            if (op.attempts < MAX_AUTO_ATTEMPTS) {
                _dispatch(opId);
                return;
            }
            op.state = InvoiceTypes.OpState.NeedsAttention;
            emit OperationNeedsAttention(opId, op.attempts);
        }

        if (!_mayRetryManually(op)) revert NotAuthorizedToRetry();
        if (op.manualAttempts >= MAX_MANUAL_ATTEMPTS) revert ManualBudgetExhausted();
        uint64 availableAt = op.lastRequestedAt + MANUAL_COOLDOWN;
        if (block.timestamp < availableAt) revert RetryCooldown(availableAt);
        uint64 userAvailableAt = _lastManualBy[opId][msg.sender] + MANUAL_PER_USER_INTERVAL;
        if (_lastManualBy[opId][msg.sender] != 0 && block.timestamp < userAvailableAt) {
            revert RetryCooldown(userAvailableAt);
        }
        op.manualAttempts += 1;
        _lastManualBy[opId][msg.sender] = uint64(block.timestamp);
        op.state = InvoiceTypes.OpState.Queued;
        _dispatch(opId);
    }

    function _mayRetryManually(Op storage op) private view returns (bool) {
        if (msg.sender == operator || msg.sender == owner()) return true;
        bytes32 invoiceId = _invoiceOf(op);
        if (invoiceId != bytes32(0) && msg.sender == _invoices[invoiceId].terms.merchant) return true;
        if (op.kind == InvoiceTypes.OpKind.Release || op.kind == InvoiceTypes.OpKind.Refund) {
            return msg.sender == _deposits[op.subjectId].payer;
        }
        return false;
    }

    /// @notice Operator confirms funding was restored and re-opens the manual delivery budget of one
    ///         operation. It never alters the payload, amount or recipient.
    function grantRetryBudget(bytes32 opId) external onlyOperator {
        Op storage op = _ops[opId];
        if (op.state == InvoiceTypes.OpState.None) revert UnknownOperation();
        op.manualAttempts = 0;
        emit RetryBudgetGranted(opId, msg.sender);
    }

    /*//////////////////////////////////////////////////////////////
                         PAUSE, INCIDENTS, FUNDING
    //////////////////////////////////////////////////////////////*/

    /// @notice Pauses or resumes new registrations and new local deposits. Already accepted liabilities
    ///         are never affected. Applied locally at once; applied on each escrow through an
    ///         authenticated callback, so local intake is not stopped until that callback lands.
    function setIntakePaused(bool paused) external onlyOperator nonReentrant {
        if (!registryFrozen) revert RegistryNotFrozen();
        if (paused == intakePaused) revert NoChange();
        _applyPause(paused);
    }

    function _applyPause(bool paused) private {
        intakePaused = paused;
        uint64 epoch = ++intakeEpoch;
        emit IntakePauseChanged(paused, epoch);
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            bytes32 id = _createOp(
                InvoiceTypes.OpKind.PauseIntake, i, bytes32(uint256(epoch)), 0, paused ? 1 : 0, epoch
            );
            _dispatch(id);
        }
    }

    function _flagIncident(uint8 code, bytes32 ref) private {
        incidentFlagged = true;
        emit IncidentFlagged(code, ref);
        if (!intakePaused) _applyPause(true);
    }

    /// @notice Settles reactive debt from this contract's native balance. Anyone may fund and call it.
    function coverDebt() external {
        _coverDebt();
    }

    /// @notice Outstanding debt owed to the system contract.
    function debt() external view returns (uint256) {
        return SYSTEM.debt(address(this));
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    function chainConfig(uint8 idx) external view returns (ChainCfg memory) {
        return _chains[idx];
    }

    function getInvoice(bytes32 id) external view returns (InvoiceView memory v) {
        Invoice storage inv = _invoices[id];
        v.terms = inv.terms;
        v.termsHash = inv.termsHash;
        v.phase = inv.phase;
        v.version = inv.version;
        v.winnerDepositId = inv.winnerDepositId;
        v.acceptedChainId = inv.winnerDepositId == bytes32(0) ? 0 : _chains[inv.acceptedChainIdx].chainId;
        v.prepareAckMask = inv.prepareAckMask;
        v.openAckMask = inv.openAckMask;
        v.registeredAt = inv.registeredAt;
    }

    function getDepositDecision(bytes32 id) external view returns (DecisionView memory v) {
        DepositRec storage d = _deposits[id];
        v.invoiceId = d.invoiceId;
        v.originChainId = d.amount == 0 ? 0 : _chains[d.chainIdx].chainId;
        v.payer = d.payer;
        v.amount = d.amount;
        v.depositedAt = d.depositedAt;
        v.decision = d.decision;
        v.reason = d.reason;
        if (d.decision == InvoiceTypes.Decision.Accept) {
            uint256 due = _invoices[d.invoiceId].terms.amount;
            v.releaseAmount = due;
            v.refundAmount = d.amount - due;
            v.releaseOpId = _opIdFor(d, InvoiceTypes.OpKind.Release, id);
            if (v.refundAmount > 0) v.refundOpId = _opIdFor(d, InvoiceTypes.OpKind.Refund, id);
        } else if (d.decision == InvoiceTypes.Decision.Refund) {
            v.refundAmount = d.amount;
            v.refundOpId = _opIdFor(d, InvoiceTypes.OpKind.Refund, id);
        }
    }

    function _opIdFor(DepositRec storage d, InvoiceTypes.OpKind kind, bytes32 depositId_)
        private
        view
        returns (bytes32)
    {
        return InvoiceTypes.opId(address(this), d.invoiceId, _chains[d.chainIdx].chainId, kind, depositId_, 1);
    }

    function getOperation(bytes32 id) external view returns (OperationView memory v) {
        Op storage op = _ops[id];
        if (op.state == InvoiceTypes.OpState.None) return v;
        v.invoiceId = _invoiceOf(op);
        v.subjectId = op.subjectId;
        v.kind = op.kind;
        v.destinationChainId = _chains[op.chainIdx].chainId;
        v.destination = _chains[op.chainIdx].escrow;
        v.amount = op.amount;
        v.aux = op.aux;
        v.version = _versionOf(op);
        v.state = op.state;
        v.attempts = op.attempts;
        v.manualAttempts = op.manualAttempts;
        v.lastRequestedAt = op.lastRequestedAt;
        v.nextEligibleAt = op.nextEligibleAt;
        v.payloadHash = keccak256(_payload(id, op));
    }

    /// @notice Sizes of the durable work queues (stale entries included until popped).
    function queueLengths() external view returns (uint256 expiry, uint256 retry) {
        return (_invoiceQueue.length(), _retryQueue.length());
    }

    /// @notice Registrations a merchant has made on a UTC day (day = timestamp / 1 days).
    function registrationsOn(address merchant, uint64 day) external view returns (uint8) {
        return _registrationsPerDay[merchant][day];
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNALS
    //////////////////////////////////////////////////////////////*/

    function _chainOf(uint256 chainId, address emitter) private view returns (bool, uint8) {
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            if (_chainId(i) == chainId && _chains[i].escrow == emitter) return (true, i);
        }
        return (false, 0);
    }

    function _validateTerms(InvoiceTypes.Terms calldata t) private view {
        if (t.amount < InvoiceTypes.MIN_INVOICE_AMOUNT || t.amount > InvoiceTypes.MAX_INVOICE_AMOUNT) {
            revert InvalidTerms(1);
        }
        if (t.expiresAt < block.timestamp + MIN_DURATION || t.expiresAt > block.timestamp + MAX_DURATION) {
            revert InvalidTerms(2);
        }
        if (t.chainMask == 0 || t.chainMask > 3) revert InvalidTerms(3);
        for (uint8 i = 0; i < InvoiceTypes.CHAIN_COUNT; i++) {
            address r = i == InvoiceTypes.CHAIN_BASE ? t.baseRecipient : t.unichainRecipient;
            if (t.chainMask & (uint8(1) << i) == 0) {
                if (r != address(0)) revert InvalidTerms(4);
            } else if (
                r == address(0) || r == address(this) || r == _chains[0].escrow || r == _chains[1].escrow
                    || r == _chains[0].token || r == _chains[1].token
            ) {
                revert InvalidTerms(5);
            }
        }
        if (t.merchant == address(0) || t.salt == bytes32(0)) revert InvalidTerms(6);
    }
}
