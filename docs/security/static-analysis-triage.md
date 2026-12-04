# Mythril triage

Tool: Mythril 0.24.8 in CI (`Symbolic analysis (Mythril)`), run on the **runtime bytecode** of
`InvoiceEscrow` and `InvoiceCoordinator` built by `forge build`. Mythril compiles sources itself without
via-IR, which these contracts require, so it analyses bytecode and cannot see source-level types or
Solidity 0.8's checked arithmetic. The full report is uploaded as the `mythril-report` artifact on every run.

Result on commit 7c9b0a6 (first run): 2 classes of finding, both false positives.

| Finding (Mythril severity)              | Count                     | Verdict        | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Integer Arithmetic Bugs, SWC-101 (High) | 12 escrow, 22 coordinator | False positive | The source has no `unchecked` blocks, so every arithmetic operation the contracts' own code performs is checked by the compiler and reverts rather than wraps. The flagged program counters are in compiler-generated dispatch and ABI-decoding code, where wrapping pointer arithmetic is intentional and bounded. The transaction sequences Mythril reports all target getters, constants or views (`getInvoice`, `MAX_ACTIVE_INVOICES()`, `TOKEN()`), plus `processDue(0)`. |
| requirement violation, SWC-123 (Medium) | 1 each                    | False positive | The sequence calls `coverDebt()`, which forwards to the Reactive system or callback proxy. With no such contract present in Mythril's symbolic world, the nested call reverts. On the real networks it is a no-op when there is no debt.                                                                                                                                                                                                                                       |

**Replay check:** Mythril's exact transactions were replayed against a real deployment on the Foundry
harness: `processDue(0)`, `getInvoice(0)`, `getInvoice(0x20000)`, `getDepositDecision(2^256-1)` and
`getLocalInvoice(1<<200)`. Every call succeeded without a panic, and invoice state and the active-invoice
count were unchanged afterwards.

## How this is kept honest

- CI fails on any Mythril finding class other than the two above, so a new kind of issue must be reviewed
  and added here before it can be accepted.
- The properties these findings touch are tested directly: `test/fuzz/Fuzz.t.sol` (amount and duration
  bounds), `test/fuzz/Adversarial.t.sol` (gas starvation, privilege boundaries, callback identity) and
  `test/invariant/Invariants.t.sol` (conservation of funds, exactly-once payout).
- Aderyn was also tried; it has been retired upstream and its installer no longer installs anything.
- This is a review aid, not an audit. See `SECURITY.md` and [slither-triage.md](slither-triage.md).
