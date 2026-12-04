# Tallyback

**One USDC invoice. Two ways to pay.**

Tallyback lets a merchant publish one USDC invoice that a client can pay on **Base Sepolia or Unichain Sepolia**.
Deposits wait in an escrow contract on the network they were paid on. A coordinator contract on **Reactive
Lasna** watches both escrows, commits **one** qualifying payment to the merchant, and returns every duplicate or
excess deposit to the wallet that sent it, on the same network. No bridge, no server in the money path.

> **Testnet only. No real funds. Not audited.** Built for the Reactive Omni Buildathon, "Set It and Forget It" track.

## Why this exists

A client who pays on one network, gets no confirmation, and pays again on another is an ordinary retry, not an
edge case. The cost lands on the merchant, who has to find the extra deposit and send it back by hand. A
contract on one network cannot see the other network, so today a person or a server has to watch both. Reactive
Omni lets a contract do the watching and the deciding, so settlement and refunds happen without anyone
operating them.

## What is in this repository

| Part                 | What it is                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts` | `InvoiceCoordinator` (Reactive Lasna) and `InvoiceEscrow` (each payment network), Solidity 0.8.29, 108 Foundry tests (unit, fuzz, invariants) |
| `apps/web`           | Next.js app: landing, merchant workspace, public checkout and receipts, proof explorer, docs                                                  |
| `apps/api`           | Fastify API: wallet sign-in, invoices (unsigned transactions), records, analytics, CSV, API keys, webhooks, OpenAPI                           |
| `apps/worker`        | Reorg-safe indexer, projection and signed webhook delivery                                                                                    |
| `packages/sdk`       | Typed client generated from the OpenAPI document, plus webhook verification                                                                   |
| `packages/devnet`    | Isolated local harness (Anvil chains with doubles) used by tests and local development                                                        |
| `scripts`            | `setup`, `dev`, deploy, code verification, live smoke runs, evidence verifier                                                                 |

## How a payment is settled

1. The merchant creates an invoice and **signs one registration transaction** on Reactive Lasna. Amount,
   deadline and the receiving wallet per network become immutable terms.
2. The coordinator asks each selected escrow to prepare and open the invoice. The payment link works only after
   every selected escrow confirms it is open.
3. A client opens the link, picks a network, approves the **exact** amount and deposits. Funds go into escrow.
4. The coordinator observes the deposit and commits one decision. The first qualifying deposit wins; a smaller
   deposit, a late one, a duplicate on the other network, or one after cancellation is refunded in full.
5. The escrow carries out the decision on its own network and the coordinator records the acknowledgement. The
   app shows **Paid** only after the release is confirmed on the destination network.

If delivery fails (for example the automation runs out of funds) the decision stays recorded, the funds stay in
escrow, and the same action can be retried. It can never pay twice. Details: [`docs/architecture.md`](docs/architecture.md).

## Honest status

| Claim                                                                                                                                                              | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts: 108 Foundry tests pass (unit, fuzz at 1,000 runs, invariants), with callbacks delivered under the live proxy's measured gas overhead                    | Verified in this repository                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Full pipeline on the isolated harness: register, activate, a genuine two-chain race, one release, refund on the loser's network, webhooks, restart, reorg handling | Verified by package tests and Playwright runs against the real contracts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Ten scenarios recorded and re-verified from chain data on the **harness**                                                                                          | Verified (`pnpm smoke:local`); labelled `isolated-test`, never live evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Chain ids, USDC addresses, callback proxies and the Lasna system contract accepting this coordinator's subscriptions and callbacks                                 | Read from the live networks and checked on a fork                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Deployed contract addresses and verified source on the public testnets                                                                                             | Deployed and verified: `deployments/testnet.json` (the same address `0x3855457ec6E422aEFfc0F807D967428FF9Be1065` on Lasna, Base Sepolia and Unichain Sepolia). Runtime code matches this repository on all three; Sourcify: full match for both escrows, runtime match for the coordinator (its constructor's default callback gas limits changed after deployment)                                                                                                                                                                                                                                                                                                 |
| Live Reactive runs (`evidence/runs/*.json`) and measured live gas, latency and recovery                                                                            | **All ten scenarios recorded and re-verified** (`pnpm evidence:verify`): `normal-base`, `normal-unichain`, `competing-deposits` (two-chain race: one release, the loser refunded on its own network), `partial-then-exact`, `excess`, `cancel`, `expiry`, `reemit-replay`, `backend-offline` and `callback-recovery` (one real delivery failure on Base Sepolia, funds held in escrow, the same release requested again and paid once). The first attempts had failed because callback gas limits were below the proxy overhead; they were raised on chain with `pnpm contracts:callback-gas --apply`. Recovery timings are recorded per run but not yet summarised |
| Third-party audit                                                                                                                                                  | None                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

This section is updated from `evidence/` and the manifest, never from memory. The proof page of a running
deployment lists only runs it has stored.

## Run it locally

You need **Node 22.12+**, **pnpm 10**, **Foundry** (`forge`, `anvil`) and **PostgreSQL**.

```bash
# PostgreSQL for tests and the local stack (any Postgres 14+ works)
docker run -d --name tallyback-pg -e POSTGRES_USER=tallyback -e POSTGRES_PASSWORD=tallyback \
  -e POSTGRES_DB=tallyback -p 5432:5432 postgres:16

git clone --recurse-submodules https://github.com/TheWeirdDee/tallyback.git
cd tallyback
pnpm setup      # checks tools, installs, builds contracts, creates .env with fresh secrets. Sends nothing.
pnpm dev        # three local chains + real contracts + API + worker + web at http://localhost:3000
```

`pnpm dev` runs the **isolated harness**: it is not Reactive and not a public network. The Anvil test wallets
are public (derived from Anvil's default mnemonic) and are for local use only. In your browser wallet, import the
account at index 2 of that mnemonic (`test test test test test test test test test test test junk`) as the
merchant and index 3 as a payer; the local stack mints each payer 1,000 test USDC and a large ETH balance. Add the
local chains (ids 84532, 1301 and 5318007 at `http://127.0.0.1:8545`, `8546`, `8547`) to your wallet.

### Tests

```bash
pnpm contracts:test      # Foundry: unit, fuzz, invariants
pnpm test                # contracts plus every package (real contracts on local chains, real Postgres)
pnpm smoke:local         # run all ten scenarios on the harness; records go to .dev/evidence
pnpm --filter @tallyback/web exec playwright install chromium
pnpm test:e2e            # browser tests: checkout, race, rejection, webhooks, keys, cancel, accessibility, links
pnpm lint && pnpm typecheck
```

The browser tests use an injected test wallet that signs in Node against the local stack. They check layouts
at 360, 768 and 1440 px, run axe (WCAG 2.2 AA tags), crawl every public link, and exercise keyboard focus and the
dialog.

## Use the API

Create a key under **Settings → API keys and webhooks** in the app. Keys can read and draft invoices; only the
signed-in wallet can register, cancel or fund.

```bash
curl -H "Authorization: Bearer $TALLYBACK_API_KEY" \
  "$ORIGIN/api/v1/workspaces/$WORKSPACE_ID/invoices?status=PAID"
```

```ts
import { createTallyback, verifyWebhook } from "@tallyback/sdk";
const tb = createTallyback({ baseUrl: ORIGIN, apiKey: process.env.TALLYBACK_API_KEY! });
const draft = await tb.createDraft(workspaceId, input); // returns an unsigned registrationTransaction
// Webhooks: Tallyback-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
verifyWebhook([currentSecret, previousSecret], rawBody, req.headers["tallyback-signature"]);
```

The OpenAPI document is `docs/openapi.json` (served at `/openapi.json`). Webhook events: `invoice.registered`,
`invoice.opened`, `deposit.received`, `deposit.decided`, `invoice.settled`, `refund.completed`, `invoice.expired`,
`invoice.cancelled`, `operation.delivery_failed`, `invoice.settlement_review`. Retries use the same event id.

## Deploy to the public testnets

This spends test funds and needs wallets you fund yourself. Full steps, faucets and recovery procedures are in
[`docs/runbook.md`](docs/runbook.md). In short: `pnpm contracts:deploy`, `pnpm contracts:verify --sourcify --write`,
run the API, worker and web against `deployments/testnet.json`, then `pnpm smoke:live` and
`pnpm evidence:verify`.

Limits of the public deployment: invoices from 1 to 100,000 USDC, expiry from 10 minutes to 30 days, 100
active invoices, 10 registrations per merchant per day, 20 deposits per invoice per network and a cap on total
escrow liability. The coordinator, the escrows and the USDC tokens are fixed at deployment; there is no upgrade
path and no administrator function that can move deposits.

## Security

Funds are controlled by the contracts alone. The API, database, Redis, webhook worker and web app can read, index,
prepare unsigned calldata and notify; they cannot sign or redirect a transfer. Details, known limitations and how
to report an issue: [`SECURITY.md`](SECURITY.md). Static analysis triage: [Slither](docs/security/slither-triage.md) and [Mythril](docs/security/static-analysis-triage.md).

## Known limitations

- Testnet only, unaudited. Reactive and the public RPCs can be slow or change; waits of minutes are normal.
- Lasna produces a block about every second, so the coordinator's Cron100 wakeup fires about every 100 seconds
  and each tick is billed: an idle coordinator spent about 0.6 lREACT per hour. Cron is switched off on the
  public deployment between runs (`pnpm contracts:cron off`); decisions and transfers do not need it, while
  automatic retries and the close after expiry or cancellation then run when anyone calls `processDue`. A
  future deployment should use Cron1000.
- Redis is used only for rate limiting; webhook jobs use a database outbox instead of a queue library. See the
  deviations in [`docs/architecture.md`](docs/architecture.md).
- The local harness simulates Reactive's observer and delivery. Its behaviour matches what the coordinator
  expects, but only live runs show the real network's timing.
- A wallet that sends USDC directly to an escrow, instead of using the Pay button, is not attributed to any
  invoice and may be unrecoverable.
- Smart-contract wallets (ERC-1271) are not supported for sign-in; EOAs only.

## Repository map

```
apps/api       Fastify API, OpenAPI, auth, webhooks routes
apps/web       Next.js app and Playwright tests (apps/web/e2e)
apps/worker    indexer, projector, outbox dispatcher, retention
packages/contracts  Solidity sources, tests, Slither config
packages/database   Drizzle schema and migrations
packages/devnet     isolated local harness
packages/sdk        generated typed client
packages/shared     chain constants, ABI, pure projection and status logic, evidence schema
scripts        setup, dev, deploy, verify, smoke, evidence
docs           architecture, runbook, security triage, OpenAPI
```

## License

MIT. See [`LICENSE`](LICENSE). The Reactive Omni library is a Git submodule under its own license.
