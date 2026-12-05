# DoraHacks submission text

**Name:** Tallyback

**Brief description (one line):** One USDC invoice link payable on Base or Unichain. Reactive Lasna settles the first qualifying deposit and refunds the other, with no bridge.

**Links:** repo https://github.com/TheWeirdDee/tallyback · demo video https://youtu.be/SYf87knSnOs · app https://tallyback-chi.vercel.app · proof https://tallyback-chi.vercel.app/proof · how to test https://tallyback-chi.vercel.app/guide

**Logo:** `apps/web/public/tallyback-logo-512.png` (also `-1024.png` and `.svg`); served at https://tallyback-chi.vercel.app/tallyback-logo-512.png

## Description (paste into the editor)

### The problem

A merchant who accepts USDC on more than one network has to pick a chain for the customer, or watch two payment addresses and reconcile them by hand. If a customer pays on both, or two customers pay the same invoice at once, someone has to notice and refund, and nothing on chain says which payment counted.

### How it works

The merchant registers one invoice with one signature. Tallyback opens an escrow for it on Base Sepolia and on Unichain Sepolia, and one coordinator contract on **Reactive Lasna** subscribes to both. Each escrow emits `DepositReceived`; Reactive sees both chains, commits the first qualifying deposit exactly once, and sends authenticated callbacks: the winning escrow releases USDC to the merchant, any other deposit is refunded to the wallet that sent it. No bridge, no server decides who gets paid, and the merchant sees **Paid** only after the release is confirmed on chain.

### Where Reactive is used

- Event subscriptions on both payment chains (`DepositReceived`, `OperationApplied`) feeding one coordinator on Lasna.
- A single on-chain decision (`DepositDecided`) and authenticated callbacks back to the escrows.
- A permissionless `processDue` for expiries, closes and retries, called by a small keeper only when work is due (cron stays off, so no billed idle ticks).

### Key features

- One invoice link, two networks; pay from either.
- Competing, duplicate and late deposits are settled or refunded automatically.
- Proof page for every run: deposit, Lasna decision and callback, each with an explorer link, re-readable from chain with `pnpm evidence:verify`.
- Wallet sign-in (signature, not a transaction), merchant dashboard, receipts, health page and a `/guide` page for testers.

### Measured, not claimed

40 of 40 planned live runs on public testnets pass (single payments on each chain, competing deposits, late, partial and excess deposits, expiry and cancel, callback failure and recovery, duplicate and replay). Across ten recorded two-chain races, deposit sent to settlement receipt was a median of 4.4 s, p90 5.9 s, worst 12.6 s; Base won 5 and Unichain won 5. Failed attempts are listed too: `evidence/CAMPAIGN.md`.

### Tech stack

Solidity (Reactive Network contracts, InvoiceCoordinator and InvoiceEscrow), Reactive Lasna, Base Sepolia, Unichain Sepolia, TypeScript, Next.js, Fastify, Postgres, viem and wagmi, Railway and Vercel. Testnet only and unaudited.

### Try it

Open https://tallyback-chi.vercel.app/guide. The no-wallet path opens a recorded run; the wallet path needs a little testnet ETH, test USDC and lREACT, all linked there.
