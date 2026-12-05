# DoraHacks submission text

**Name:** Tallyback

**Brief description (one line):** One USDC invoice link payable on Base or Unichain. Reactive Lasna settles the first qualifying deposit and refunds the other, with no bridge.

**Links:** repo https://github.com/TheWeirdDee/tallyback · demo video https://youtu.be/SYf87knSnOs · app https://tallyback-chi.vercel.app · proof https://tallyback-chi.vercel.app/proof · how to test https://tallyback-chi.vercel.app/guide

**Logo:** `apps/web/public/tallyback-logo-512.png` (also `-1024.png` and `.svg`); served at https://tallyback-chi.vercel.app/tallyback-logo-512.png

## Description (paste into the editor)

# Tallyback: one USDC invoice, get paid once

> A client can pay one invoice on **Base Sepolia or Unichain Sepolia**. If they pay twice, on one network or on both, a **Reactive** contract on Lasna settles exactly one payment to the merchant and returns every duplicate or excess deposit to the wallet that sent it, on the network it came from. No bridge, and no server decides who gets paid.

Built for the Reactive Omni Buildathon, track **Set It and Forget It**. Testnet only, no real funds, not audited.

- Demo video (2 min 23 s): https://youtu.be/SYf87knSnOs
- Live app: https://tallyback-chi.vercel.app
- How to test it, with and without a wallet: https://tallyback-chi.vercel.app/guide
- On-chain proof, every step linked to its explorer: https://tallyback-chi.vercel.app/proof
- Code: https://github.com/TheWeirdDee/tallyback

## The problem

A client pays an invoice on Base. Their wallet shows the transaction as pending, so they try again on Unichain. That is an ordinary retry, not an edge case, and it leaves the merchant holding two deposits on two networks. Someone has to notice, work out who sent the extra one and send it back on the right network.

A contract on Base cannot see Unichain, and the reverse. So today a person or a trusted server has to watch both networks, decide who gets paid and move the money. Merchants who accept stablecoins on more than one chain either force the customer onto one chain or reconcile two payment addresses by hand. When two customers, or one impatient customer, pay the same invoice at the same moment, nothing on chain says which payment counted.

## What Tallyback does

The merchant connects a wallet, signs in with a message (a signature, not a transaction) and creates an invoice: amount in USDC, deadline, and a receiving wallet for each network they want to accept. They register it with **one signature**. The terms are fixed on chain at that point; nobody can change the amount, deadline or receiving wallets afterwards.

The merchant gets one payment link. The payer opens it, the page reads the terms back from the contracts and checks them against the merchant's record, and the payer picks the network where they hold USDC, approves exactly the amount due and deposits into that network's escrow.

From there Reactive does the work:

1. Each **InvoiceEscrow** (one on Base Sepolia, one on Unichain Sepolia) holds the deposit and emits `DepositReceived`.
2. One **InvoiceCoordinator** on **Reactive Lasna** subscribes to those events on both chains. It sees both deposits in one place.
3. It commits the **first qualifying deposit it observes**, exactly once, and records a `DepositDecided` event.
4. It sends authenticated callbacks to the escrows. The winning escrow releases USDC to the merchant. Any other deposit is refunded in full to the wallet that sent it, on its own network.
5. Each escrow reports back with `OperationApplied`, so the coordinator can acknowledge delivery.

The merchant dashboard shows **Paid** only after the release is confirmed on the destination network, not when the decision is made.

## How Reactive is used

Reactive is not decoration here; it is the part that makes the product possible.

- **Cross-chain event subscriptions.** The coordinator subscribes to `DepositReceived` and `OperationApplied` on both payment chains. That is how one contract can see two networks without a bridge or an off-chain watcher.
- **One decision point.** Because both chains feed a single contract, "first qualifying deposit wins" is decided by the chain, not by whoever runs a server. A committed decision is irrevocable.
- **Authenticated callbacks.** The escrows only accept instructions from the network's Reactive callback proxy. Each escrow rebuilds the payload, compares its hash, and applies each operation at most once. Anyone can ask it to repeat a stored result, which moves no tokens.
- **Fast enough for checkout.** With Omni's roughly one-second blocks the decision lands within seconds of the first qualifying deposit.
- **Retries and deferred work.** Failed callbacks are retried by the coordinator with backoff (30 s, doubling, capped at 15 min) for up to six automated attempts, then by `retryOperation` with cooldowns. None of this can change the payload, amount or recipient.
- **Permissionless `processDue`.** Cron wakeups are billed, so the public deployment keeps cron off. A small keeper wallet calls `processDue` only when an expiry, close or retry is actually due, after probing for free. `processDue` is permissionless and only executes work the coordinator already scheduled, so the keeper holds no privileges. If it runs out of lREACT, closes and retries wait until it is funded, and the health page shows its balance.

## Payment rules

- A deposit smaller than the amount due is refunded in full and never combined with another.
- A larger deposit settles the invoice and the excess is refunded as a separate operation.
- A deposit that arrives after another winner, after expiry or after cancellation is refunded in full on its own network.
- An invoice that nobody pays expires, and cancelling an open invoice closes both escrows.
- Invoice lifecycle: `Preparing`, then `Open` (the link is offered only once both escrows acknowledge), then `Committed`, `Expired` or `Cancelled`.

## Features

- One invoice link, two networks; pay from either.
- Competing, duplicate, partial, excess and late deposits settled or refunded automatically.
- Wallet sign-in with no password; merchant workspaces with tenant isolation.
- Merchant dashboard: invoices, payments with Reactive's decision and the transfers that followed, refunds, analytics, settings, and a developers page.
- Payer receipts and a payer-side status page for each deposit.
- **Proof pages** for every recorded run: deposit, Lasna decision and callback, each with an explorer link and finality. Every record re-reads from chain with `pnpm evidence:verify`.
- A **health page** that reports subscription state, coordinator funding, keeper balance, indexer lag and open incidents, and refuses to claim "healthy" when it cannot confirm it.
- A **`/guide`** page for judges and testers with live readiness, a no-wallet path and a funded-wallet path.
- Invoice recovery straight from RPC (`pnpm invoice:recover`), encrypted database backup and restore, and webhook delivery through a database outbox.

## Measured, not claimed

All of this ran on the public testnets, and the evidence is in the repository.

- **40 of 40 planned live runs pass**: single payments on each chain, competing cross-chain deposits (at least one win per network), late, partial and excess deposits, expiry and cancel, callback failure and recovery, and duplicate and replay safety. Failed and aborted attempts stay listed in `evidence/CAMPAIGN.md`.
- **Ten recorded two-chain races:** deposit sent to settlement receipt took a **median of 4.4 s, p90 5.9 s, worst 12.6 s**. Base won five and Unichain won five. The broadcast order is recorded per run, and cross-chain order is never inferred from block clocks.
- Times come from one monotonic clock in the run script that polls chain state every 2 seconds, so each value is accurate to about one poll interval plus RPC latency.

## The demo

The video shows the real hosted app: a merchant connects, signs in and registers an invoice; two payers on different networks connect, approve and deposit at the same moment; one is paid and the other refunded; the merchant sees Paid; and the proof page links every transaction. The wallets in the recording are injected test wallets driven by a script, and waiting time is sped up and labelled on screen.

## Tech stack

- **Contracts:** Solidity 0.8.29 with Foundry tests, `InvoiceCoordinator` on Reactive Lasna and `InvoiceEscrow` on each payment network. Same address on all three networks: `0x3855457ec6E422aEFfc0F807D967428FF9Be1065`, source verified on Sourcify.
- **Networks:** Reactive Lasna, Base Sepolia, Unichain Sepolia. USDC for payments, ETH for gas on the payment chains, lREACT for Reactive gas.
- **Backend:** TypeScript, Fastify API, an indexer worker that rebuilds state from canonical events, Postgres, and a keeper service.
- **Frontend:** Next.js, viem and wagmi, with Playwright end-to-end and axe accessibility checks.
- **Hosting:** Railway for the services, Vercel for the web app.

## Known limitations

- Testnet only and unaudited. Reactive and the public RPCs can be slow or change.
- The keeper needs lREACT to keep closing expired invoices and retrying; a future deployment should use Cron1000.
- USDC sent straight to an escrow instead of through the Pay button is not attributed to any invoice and may be unrecoverable.
- Sign-in supports externally owned accounts, not smart-contract wallets.

## Try it

Open https://tallyback-chi.vercel.app/guide. The no-wallet path opens a recorded run in one click. The wallet path needs a little testnet ETH, test USDC and lREACT, with faucet links on the page.
