# Architecture

## The problem, and why Reactive

A merchant who accepts the same invoice on two networks has to decide, after the fact, which payment counts.
A normal contract on one network cannot see a deposit on the other, so someone has to watch both and send a
refund by hand. Reactive Omni lets one contract on Reactive Lasna subscribe to events on both networks and
send authenticated callbacks back to each of them. That makes the decision a contract, not a server.

## Components

```mermaid
flowchart LR
  M[Merchant wallet] -->|register, cancel| C[InvoiceCoordinator<br/>Reactive Lasna]
  P[Payer wallet] -->|approve, deposit| EB[InvoiceEscrow<br/>Base Sepolia]
  P -->|approve, deposit| EU[InvoiceEscrow<br/>Unichain Sepolia]
  EB -->|DepositReceived, OperationApplied| C
  EU -->|DepositReceived, OperationApplied| C
  C -->|callback via Base proxy| EB
  C -->|callback via Unichain proxy| EU
  EB -->|USDC| R1[Merchant or original payer]
  EU -->|USDC| R2[Merchant or original payer]
  EB & EU & C -.->|read only| W[Worker: indexer and webhooks]
  W --> DB[(PostgreSQL)]
  DB --> A[API]
  A --> UI[Web app and integrators]
  UI -.->|unsigned transactions| M
  UI -.->|unsigned transactions| P
```

The dotted lines are the untrusted side. The worker, database, API and web app never hold a key that can move
funds, choose a winner or change a recipient. If they disappear, the contracts still settle, and any wallet can
read every state from the chains.

## Contracts (`packages/contracts`)

- **`InvoiceCoordinator`** (Lasna). Stores invoice terms and a commitment hash, subscribes to each escrow's
  `DepositReceived` and `OperationApplied` events and to a cron topic, and commits one decision per deposit.
  The first qualifying deposit it observes for an invoice wins. Every decision creates immutable
  operations (prepare, open, close, release, refund, pause) with a payload hash, and requests the callbacks.
- **`InvoiceEscrow`** (one per payment network). Holds USDC deposits. Accepts instructions only from the
  network's Reactive callback proxy, rebuilds each payload and compares its hash, applies each operation at
  most once, and emits `OperationApplied` so Lasna can acknowledge it. Anyone can ask it to repeat a stored
  result (`reemitOperationResult`) without moving tokens.

Invoice lifecycle on the coordinator: `Preparing` (prepare callbacks sent to each selected escrow) → `Open`
(open callbacks acknowledged; the payment link may be offered) → `Committed` (a deposit won) or `Expired` or
`Cancelled`. A committed decision is irrevocable. The UI shows `Paid` only after the release is confirmed on
the destination network.

Deposit rules: a deposit smaller than the amount due is refunded in full and never combined; a larger deposit
settles the invoice and the excess is refunded as a separate operation; a deposit that arrives after another
winner, after expiry or after cancellation is refunded in full on its own network.

## Operations and recovery

Operations have a state (`Queued`, `Requested`, `Acked`, `Superseded`, `NeedsAttention`). Delivery is retried by
the coordinator with backoff (30 s, doubling, capped at 15 min) up to six automated attempts. After that, the
merchant, the depositing wallet or the operator can call `retryOperation` (three manual attempts, at least 60 s
apart, once per 15 minutes per caller). The operator can reopen the manual budget with `grantRetryBudget`. None of this can change the payload, amount
or recipient. `CLOSE` operations for committed, expired and cancelled invoices are queued lazily and dispatched
on later cron wakeups, which keeps a decision's gas bounded.

## Indexer and API (`apps/worker`, `apps/api`)

The worker reads logs over plain HTTP RPC from the deployment block, records scanned block hashes, rewinds to
the common ancestor on a reorganisation and marks orphaned events non-canonical. A pure function
(`reduceInvoice` in `packages/shared`) projects canonical events into invoice and deposit state, so the same
events always give the same state and a projection can be rebuilt from scratch. Webhooks are written to an
outbox in the same transaction as the projection and delivered with leases (`SKIP LOCKED`) and a retry
schedule of 30 s, 2 min, 10 min, 1 h, 6 h and 24 h. A previously delivered event cannot be recalled, so a
reorganisation that undoes one produces an `invoice.settlement_review` correction event.

The API prepares **unsigned** transactions (registration, cancellation, approval, deposit) and simulates them.
It never signs. A transaction hash reported by a browser is only a hint: the API re-reads the receipt itself.

## Deviations from the product brief

- **Redis is used only for rate limiting.** The brief suggested queue workers on Redis. Webhook jobs use a
  database outbox with leased rows instead, which makes "event written" and "event queued" one transaction and
  removes a second store that could disagree with the first.
- Local development and tests use a harness (three Anvil chains with doubles for the system contract, callback
  proxy and USDC at their real addresses). It stands in for Reactive's observer and delivery and is labelled
  `isolated-test` everywhere. It is never used as evidence about the public networks.

## Gas

The coordinator reserves 350,000 gas per dispatched callback in its budget and dispatches at most two
operations immediately per transaction, queueing the rest. Measured on the isolated harness with a lean mock of
the system contract (so these exclude Reactive's own accounting): winning deposit with excess about 415k,
duplicate refund about 229k, open acknowledgement about 262k, a cron wakeup that processes four jobs about 573k.
Live measurements replace these once the public run campaign is recorded; see `evidence/`.
