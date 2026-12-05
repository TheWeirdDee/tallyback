# Tallyback

**One USDC invoice. Get paid once.**

A client can pay a Tallyback invoice on **Base Sepolia or Unichain Sepolia**. If they pay twice, on one network
or on both, a Reactive contract on **Reactive Lasna** settles exactly one payment to the merchant and returns
every duplicate or excess deposit to the wallet that sent it, on the network it came from. No bridge, and no
server decides who gets paid or moves funds. A small keeper wallet only triggers deferred work (expiry, closes,
retries) by calling the coordinator's permissionless `processDue`; see [Known limitations](#known-limitations).

|                        |                                                                                                                                  |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Live app**           | https://tallyback-chi.vercel.app ([how to use it](https://tallyback-chi.vercel.app/guide))                                       |
| **On-chain proof**     | https://tallyback-chi.vercel.app/proof: ten scenarios run live on the public testnets, every step linked to its explorer         |
| **Demo video**         | _Link added with the submission (under three minutes)_                                                                           |
| **Buildathon track**   | Reactive Omni Buildathon, **Every Second Counts**                                                                                |
| **Deployed contracts** | `0x3855457ec6E422aEFfc0F807D967428FF9Be1065` on all three networks ([details](#deployed-contracts)), source verified on Sourcify |
| **Status**             | Testnet only. No real funds. No third-party audit                                                                                |

## The problem

A client pays an invoice on Base. Their wallet shows the transaction as pending, so they try again on Unichain.
That is an ordinary retry, not an edge case, and it leaves the merchant holding two deposits on two networks.
Someone has to notice, work out who sent the extra one and send it back on the right network.

A contract on Base cannot see Unichain, and the reverse, so today a person or a trusted server has to watch both
networks and decide who gets paid. Tallyback moves that decision into a Reactive contract. With Omni's
roughly one-second blocks the decision lands within seconds of the first qualifying deposit the coordinator
sees, fast enough for a checkout,
and the race between two deposits on two networks is settled by the chain, not by whoever operates a server.

## The full loop on-chain

From the recorded live race ([`competing-deposits`](evidence/runs/competing-deposits-20261203T134412Z-222e.json),
[trace](https://tallyback-chi.vercel.app/proof/competing-deposits-20261203T134412Z-222e)): one invoice, one
deposit on each network, one release, one refund.

| #   | What happened                                                        | Network          | Transaction                                                                                                             |
| --- | -------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 1   | **Origin:** the deposit the coordinator sees first arrives           | Base Sepolia     | [`0x9e2d3dc4…8448`](https://sepolia.basescan.org/tx/0x9e2d3dc444f1530b76adf6f7cb59de5b9a90c9565a20d05300e372f8acad8448) |
| 2   | **Reactive:** the coordinator commits that deposit as the payment    | Reactive Lasna   | [`0xe845aa3b…f4b6`](https://lasna.reactscan.net/tx/0xe845aa3b9f6c7df770403140306905cefcfb488e6521aa08c06d2ca8e198f4b6)  |
| 3   | **Callback:** the escrow releases the invoice amount to the merchant | Base Sepolia     | [`0xe1496a79…abfb`](https://sepolia.basescan.org/tx/0xe1496a792b7852577c855a1d0c516adcab7bf6ee05304940cddee4352f8dabfb) |
| 4   | **Origin:** a second deposit for the same invoice arrives            | Unichain Sepolia | [`0x432801e3…a16f`](https://sepolia.uniscan.xyz/tx/0x432801e3c7024b9858c000e3f4f3f0e0bfbe12ef0373cfaf5b027182b469a16f)  |
| 5   | **Reactive:** the coordinator marks it for return                    | Reactive Lasna   | [`0x8320b69a…e042`](https://lasna.reactscan.net/tx/0x8320b69ab8cb41ab8dcce3fd13c1273f4e4f3a3081333b75cff725d6dc26e042)  |
| 6   | **Callback:** the escrow refunds it in full to its payer             | Unichain Sepolia | [`0x44535e23…003a`](https://sepolia.uniscan.xyz/tx/0x44535e239781d6bf02e1c8250522332e256bc264ff3aafb556c699c5fb2a003a)  |

The full trace has 35 event entries from 21 transactions, including registration, both escrows opening and every
acknowledgement. In this run Base won; the newest featured race on the site was won by Unichain. The winner is
whichever qualifying deposit the coordinator sees first, and each record's decision events say which it was.

### Measured on the public testnets

Times come from one monotonic clock in the run script, which polls chain state every 2 seconds, so each value is
accurate to about one poll interval plus RPC latency. Cross-chain order is not inferred from block clocks.

**Campaign** ([`evidence/CAMPAIGN.md`](evidence/CAMPAIGN.md), every attempt listed, failed ones included): all 40 of
the 40 planned runs pass and every counted record re-reads from chain with `pnpm evidence:verify`. **Ten races:
deposit sent to settlement receipt median 4.4 s, p90 5.9 s, worst 12.6 s; Base won 5, Unichain won 5.** The broadcast
order is recorded per run. The expiry and cancel cohorts needed the keeper (cron stays off on the public deployment);
earlier attempts that failed a preflight or timed out while it was unfunded stay listed as failures.

Single recorded runs:

| Scenario                                    | Deposit submitted → merchant release confirmed | Deposit confirmed → Reactive decision seen | Retries |
| ------------------------------------------- | ---------------------------------------------: | -----------------------------------------: | ------: |
| One payment on Base Sepolia                 |                                          4.4 s |                                      2.3 s |       0 |
| One payment on Unichain Sepolia             |                                          7.0 s |                                      2.7 s |       0 |
| Two competing deposits, one on each network |                                          4.4 s |                                      2.7 s |       0 |
| A payment above the invoice amount          |                                          4.0 s |                                      2.3 s |       0 |
| A partial payment, then the exact amount    |                                          4.1 s |                                      2.5 s |       0 |
| Settlement with the app's servers stopped   |                                          6.2 s |                                      2.3 s |       0 |
| Recovery after a real failed delivery       |                                         35.8 s |                                      2.4 s |       1 |

## How it works

```mermaid
sequenceDiagram
    participant M as Merchant
    participant L as InvoiceCoordinator (Reactive Lasna)
    participant B as InvoiceEscrow (Base Sepolia)
    participant U as InvoiceEscrow (Unichain Sepolia)
    participant C as Client
    M->>L: registerInvoice(terms), signed once
    L-->>B: callback: prepare, then open
    L-->>U: callback: prepare, then open
    C->>B: deposit(invoiceId, amount)
    C->>U: deposit(invoiceId, amount), a retry
    B-->>L: DepositReceived (observed by react)
    U-->>L: DepositReceived (observed by react)
    Note over L: commits the first qualifying deposit, once
    L-->>B: callback: executeRelease to the merchant
    L-->>U: callback: executeRefund to the payer
    B-->>L: OperationApplied (acknowledged)
    U-->>L: OperationApplied (acknowledged)
```

1. The merchant creates an invoice and **signs one registration transaction** on Reactive Lasna. Amount, deadline
   and the receiving wallet on each network become fixed terms.
2. The coordinator asks each selected escrow to prepare and open the invoice. The payment link works only after
   every selected escrow has confirmed it is open.
3. The client opens the link, picks a network, approves the **exact** amount and deposits into the escrow.
4. The coordinator's `react` sees the deposit and commits one decision. The first qualifying deposit wins. A
   smaller deposit, a late one, a duplicate on either network or one after cancellation is refunded in full;
   an overpayment settles the invoice and the excess is returned.
5. Each escrow carries out its instruction on its own network and emits the result, which the coordinator
   records. The app shows **Paid** only after the release has confirmed on the destination network.

### What the Reactive contract does

`InvoiceCoordinator` is not a relay. It holds the only copy of the decision rules and the settlement state:

- **Subscriptions** to `DepositReceived` and `OperationApplied` on both escrows, plus a cron topic for wakeups.
- **The decision:** which deposit settles each invoice, what each other deposit gets back, and the invoice's
  phase (open, committed, settled, expired, cancelled). Escrows only do what an authenticated callback tells
  them, and only once per operation id.
- **Delivery and recovery:** every release, refund, open and close is an operation with a fixed payload. A
  failed delivery keeps the decision and leaves the funds in escrow; the same payload can be requested again
  with backoff, by anyone once it is due, and the escrow refuses to apply it twice.
- **Limits:** amount and duration bounds, active-invoice and per-merchant rate limits, and a cap on total
  escrow liability, so a public deployment cannot be flooded.

Base Sepolia now produces blocks every 200 ms, so every deadline, cooldown and retry interval in the contracts
uses timestamps, never block counts. Details: [`docs/architecture.md`](docs/architecture.md).

## All ten live scenarios

Each record in [`evidence/runs`](evidence/runs) was produced on the public testnets by `pnpm smoke:live` and
re-read from the chains by `pnpm evidence:verify` (receipts, logs, balances and expected outcomes).

| Scenario                                  | Record                                                                              | What it shows                                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| One payment on Base Sepolia               | [`normal-base`](evidence/runs/normal-base-20261203T134250Z-aed2.json)               | Register, open on both networks, pay, release, Paid                                                            |
| One payment on Unichain Sepolia           | [`normal-unichain`](evidence/runs/normal-unichain-20261203T152723Z-b61b.json)       | The same on the other network                                                                                  |
| Two competing deposits                    | [`competing-deposits`](evidence/runs/competing-deposits-20261203T134412Z-222e.json) | One release, the other deposit refunded on its own network                                                     |
| A partial payment, then the exact amount  | [`partial-then-exact`](evidence/runs/partial-then-exact-20261203T151629Z-7b81.json) | The short payment refunded in full, the invoice stays open, the exact payment settles                          |
| A payment above the invoice amount        | [`excess`](evidence/runs/excess-20261203T152755Z-b26a.json)                         | Invoice amount released, the excess refunded                                                                   |
| A cancellation                            | [`cancel`](evidence/runs/cancel-20261203T154143Z-cb62.json)                         | Cancelled on Reactive and both escrows closed, so no payment can settle it                                     |
| An invoice reaching its deadline          | [`expiry`](evidence/runs/expiry-20261203T154325Z-26ea.json)                         | Expired on Reactive, both escrows closed                                                                       |
| Replaying a lost event                    | [`reemit-replay`](evidence/runs/reemit-replay-20261203T154216Z-a928.json)           | A re-emitted result is recognised and moves no funds                                                           |
| Settlement with the app's servers stopped | [`backend-offline`](evidence/runs/backend-offline-20261203T154253Z-e315.json)       | Payment settles with the API and worker stopped: the contracts alone settle it                                 |
| Recovery after a real failed delivery     | [`callback-recovery`](evidence/runs/callback-recovery-20261204T095134Z-97cb.json)   | A real `CallbackFailure` on Base Sepolia, funds held in escrow, the same release requested again and paid once |

## Try it on the testnets

**Step-by-step guide with expected screens: https://tallyback-chi.vercel.app/guide.** It has a no-wallet path
(check the proof in three clicks) and a full payment path. In short:

1. Get test USDC for Base Sepolia or Unichain Sepolia from [Circle's faucet](https://faucet.circle.com/) and a
   little ETH on the same network for fees. Registering an invoice also needs a small amount of lREACT on
   Reactive Lasna: send about 0.002 Base Sepolia ETH to the faucet contract
   `0x2afaFD298b23b62760711756088F75B7409f5967` and the same address receives about 0.2 lREACT.
2. Open https://tallyback-chi.vercel.app, choose **Open app**, connect a wallet and sign in. Signing in sends
   nothing.
3. Create an invoice, accept both networks and sign the registration. Wait until it shows as open.
4. Open the payment link in two different wallets and pay once on each network.
5. Watch the invoice: one payment is released to you and the other is returned to its payer. The receipt and
   the proof pages link every step to its explorer.

## Deployed contracts

The same address on every network, recorded with deployment blocks in
[`deployments/testnet.json`](deployments/testnet.json).

| Contract             | Network                  | Address                                                                                                                         |
| -------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `InvoiceCoordinator` | Reactive Lasna (5318007) | [`0x3855457ec6E422aEFfc0F807D967428FF9Be1065`](https://lasna.reactscan.net/address/0x3855457ec6E422aEFfc0F807D967428FF9Be1065)  |
| `InvoiceEscrow`      | Base Sepolia (84532)     | [`0x3855457ec6E422aEFfc0F807D967428FF9Be1065`](https://sepolia.basescan.org/address/0x3855457ec6E422aEFfc0F807D967428FF9Be1065) |
| `InvoiceEscrow`      | Unichain Sepolia (1301)  | [`0x3855457ec6E422aEFfc0F807D967428FF9Be1065`](https://sepolia.uniscan.xyz/address/0x3855457ec6E422aEFfc0F807D967428FF9Be1065)  |

Payment token: Circle test USDC, `0x036CbD53842c5426634e7929541eC2318f3dCF7e` on Base Sepolia and
`0x31d0220469e10c4E71834a79b1f276d740d3768F` on Unichain Sepolia. Sourcify reports a full match for both escrows
and a runtime match for the coordinator (its constructor's default callback gas limits were raised after it was
deployed and applied on chain with `setCallbackGas`).

## Quality and security

- **Contracts:** 111 Foundry tests: unit tests, fuzz tests at 1,000 runs each (including gas-starved callbacks,
  privilege boundaries and callback sender identity) and invariant tests over random sequences (funds
  conserved, exactly one payout, liabilities always backed). Callbacks in tests are delivered under the live
  proxy's measured gas overhead.
- **Static and symbolic analysis in CI:** Slither fails the build on any High finding; Mythril fails it on any
  untriaged class. Triage: [Slither](docs/security/slither-triage.md), [Mythril](docs/security/static-analysis-triage.md).
- **Application:** API and worker tests against real Postgres and real contracts on local chains, including
  reorgs, restarts, idempotency and signed webhooks. Playwright browser tests cover checkout, the two-chain race,
  wallet rejection, cancellation, receipts, keyboard focus and axe accessibility checks at 360, 768 and 1440 px.
- **Custody:** funds are controlled by the contracts alone. The API, database, worker and web app can read,
  index, prepare unsigned transactions and notify; they cannot sign or redirect a transfer. There is no upgrade
  path and no administrator function that can move deposits. See [`SECURITY.md`](SECURITY.md).
- **No third-party audit.** Do not use this with real funds.

## Run it locally

You need **Node 22.12+**, **pnpm 10**, **Foundry** (`forge`, `anvil`) and **PostgreSQL 14+**.

```bash
docker run -d --name tallyback-pg -e POSTGRES_USER=tallyback -e POSTGRES_PASSWORD=tallyback \
  -e POSTGRES_DB=tallyback -p 5432:5432 postgres:16

git clone --recurse-submodules https://github.com/TheWeirdDee/tallyback.git
cd tallyback
pnpm setup      # checks tools, installs, builds contracts, creates .env with fresh secrets. Sends nothing.
pnpm dev        # three local chains + real contracts + API + worker + web at http://localhost:3000
```

`pnpm dev` runs an **isolated harness**, not Reactive and not a public network: three Anvil chains with the real
contracts and a simulated Reactive observer and callback delivery. Its test wallets are public (Anvil's default
mnemonic, `test test test test test test test test test test test junk`). Import index 2 as the merchant and
index 3 as a payer; each payer gets 1,000 test USDC. Add the local chains (ids 84532, 1301 and 5318007 at
`http://127.0.0.1:8545`, `8546` and `8547`) to your wallet.

```bash
pnpm contracts:test      # Foundry: unit, fuzz, invariants
pnpm test                # contracts plus every package (real contracts on local chains, real Postgres)
pnpm smoke:local         # all ten scenarios on the harness; records go to .dev/evidence
pnpm --filter @tallyback/web exec playwright install chromium
pnpm test:e2e            # browser tests
pnpm lint && pnpm typecheck
pnpm evidence:verify     # re-read every live record in evidence/runs from the public chains
```

## Deploy your own

This spends test funds from wallets you fund yourself. Steps, faucets and recovery procedures:
[`docs/runbook.md`](docs/runbook.md). In short: `pnpm contracts:deploy`, `pnpm contracts:verify --sourcify --write`,
run the API, worker and web against `deployments/testnet.json`, then `pnpm smoke:live` and `pnpm evidence:verify`.
The hosted demo runs the web app on Vercel and the API, worker and Postgres on Railway
([`deploy/railway.Dockerfile`](deploy/railway.Dockerfile)).

Limits of the public deployment: invoices from 1 to 100,000 USDC, deadlines from 10 minutes to 30 days, 100
active invoices, 10 registrations per merchant per day, 20 deposits per invoice per network and a cap on total
escrow liability.

## API and webhooks

Create a key under **Settings → API keys and webhooks**. Keys can read and draft invoices; only the signed-in
wallet can register, cancel or fund.

```ts
import { createTallyback, verifyWebhook } from "@tallyback/sdk";
const tb = createTallyback({ baseUrl: ORIGIN, apiKey: process.env.TALLYBACK_API_KEY! });
const draft = await tb.createDraft(workspaceId, input); // returns an unsigned registrationTransaction
// Tallyback-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
verifyWebhook([currentSecret, previousSecret], rawBody, req.headers["tallyback-signature"]);
```

OpenAPI: [`docs/openapi.json`](docs/openapi.json), served at `/openapi.json`. Events: `invoice.registered`,
`invoice.opened`, `deposit.received`, `deposit.decided`, `invoice.settled`, `refund.completed`,
`invoice.expired`, `invoice.cancelled`, `operation.delivery_failed` and `invoice.settlement_review`. Retries keep
the same event id.

## Known limitations

- Testnet only and unaudited. Reactive and the public RPCs can be slow or change.
- Lasna produces a block about every second, so the Cron100 wakeup fires about every 100 seconds and every tick
  is billed (about 0.6 lREACT per hour when idle). Cron is switched off on the public deployment between runs
  (`pnpm contracts:cron off`). Deposits, decisions, releases and refunds do not need it; automatic retries and
  the close after expiry or cancellation then run when anyone calls `processDue`. On the hosted deployment a
  keeper service (Railway, `apps/worker/src/keeper-main.ts`) does that: it probes for due work for free and only
  sends a transaction when some is due. `processDue` is permissionless and only executes work the coordinator
  already scheduled, so the keeper holds no privileges. Once a delivery's automatic attempts are spent, `retryOperation` is limited to
  the merchant, the depositor or the operator, with cooldowns. If the keeper
  runs out of lREACT, closes and retries wait until it is funded; the Health page shows its balance. A future
  deployment should use Cron1000.
- USDC sent straight to an escrow, instead of through the Pay button, is not attributed to any invoice and may
  be unrecoverable.
- Sign-in supports externally owned accounts only, not smart-contract wallets (ERC-1271).
- Redis is used only for rate limiting; webhook jobs use a database outbox.

## Repository map

| Path                 | What it is                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `packages/contracts` | `InvoiceCoordinator` (Reactive Lasna) and `InvoiceEscrow` (each payment network), Solidity 0.8.29, Foundry tests |
| `apps/web`           | Next.js app: landing page, merchant workspace, checkout and receipts, proof explorer, docs; Playwright tests     |
| `apps/api`           | Fastify API: wallet sign-in, invoices as unsigned transactions, records, analytics, CSV, API keys, webhooks      |
| `apps/worker`        | Reorg-safe indexer, projection and signed webhook delivery                                                       |
| `packages/shared`    | Chain constants, ABI, pure projection and status logic, evidence schema                                          |
| `packages/database`  | Drizzle schema and migrations                                                                                    |
| `packages/sdk`       | Typed client generated from the OpenAPI document, plus webhook verification                                      |
| `packages/devnet`    | The isolated local harness used by tests and `pnpm dev`                                                          |
| `scripts`            | Setup, dev, deploy, verification, live smoke runs and the evidence verifier                                      |
| `docs`               | Architecture, runbook, security triage, OpenAPI                                                                  |
| `evidence/runs`      | Live testnet run records                                                                                         |

## License

MIT. See [`LICENSE`](LICENSE). The Reactive Omni library is a Git submodule under its own license.
