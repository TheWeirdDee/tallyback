# Operator runbook

Everything here is testnet. Commands that spend funds say so.

## 1. Prerequisites and funding (owner actions)

| Need                                                          | Where                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lREACT on Reactive Lasna for the deployer and the coordinator | Send Base Sepolia ETH to the Lasna faucet contract `0x2afaFD298b23b62760711756088F75B7409f5967` (`request(address)`; 1 ETH gives 100 lREACT, per the Reactive docs) |
| Base Sepolia and Unichain Sepolia ETH                         | Any Sepolia faucet                                                                                                                                                  |
| Test USDC for payer wallets                                   | https://faucet.circle.com/ (Base Sepolia and Unichain Sepolia)                                                                                                      |

The payer wallets used by `smoke:live` need at least 12 test USDC and a little ETH on each payment network.

To turn Base Sepolia ETH held by one of the local keystores into lREACT (it checks the faucet's code first and
waits until the lREACT arrives on Lasna):

```bash
pnpm fund:lreact deployer 0.1                 # spends 0.1 Base Sepolia ETH, mints 10 lREACT to the deployer
pnpm fund:lreact deployer 0.02 --to 0xADDRESS # mints 2 lREACT straight to another address (merchant, keeper)
```

## 2. Deploy

```bash
cp .env.example .env            # then set RPC URLs, keystore paths, OPERATOR_ADDRESS
pnpm contracts:deploy --dry-run # checks balances and prints the plan, sends nothing
pnpm contracts:deploy           # spends test funds; resumable, safe to re-run after a crash
pnpm contracts:verify --sourcify --write
```

The deploy script signs transactions locally and stores each raw transaction before broadcasting, so a crash
between broadcast and bookkeeping cannot deploy twice. Order: coordinator on Lasna, escrows on both payment
networks (each bound to its callback proxy, the coordinator and the USDC address), `configureRegistry`,
`freezeRegistryAndSubscribe`, the callback gas limits (`setCallbackGas`, only where the profile differs from
the constructor defaults), then funding. It writes `deployments/testnet.json` atomically. `contracts:verify`
compares on-chain runtime code with the compiler output (immutables masked) and, with `--sourcify`, verifies
source on Sourcify.

## 3. Run the services

API and worker need `DATABASE_URL`, the manifest, RPC URLs and the two generated secrets. Run migrations first
(`pnpm db:migrate`). The worker refuses to start if the code at a manifest address does not match the manifest.
`/healthz` is liveness; `/readyz` fails if the database is unreachable or the indexer is stale.

### Keeper (replaces the billed cron wakeup)

Cron stays off on the public deployment (see Troubleshooting: every tick is billed). The keeper does the same
job only when there is work: every minute it measures, with a free `eth_call`, how much gas `processDue` would
use right now (a small probe contract is injected with a state override, never deployed). When that shows an
invoice to expire or close, or a retry that is due, it sends `processDue(8)`; otherwise it sends nothing.
`processDue` is permissionless, so the keeper wallet has no privileges and only pays gas (about 0.1 lREACT for
a call that does work). It stops after 12 transactions an hour, refuses to send unless it holds 0.1 lREACT and the gas limit times the max fee (the Lasna node requires that much to be available), and stops
draining if a call does much less work than probed.

| Where          | How                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Railway        | Service `keeper`: `RAILWAY_DOCKERFILE_PATH=deploy/railway.Dockerfile`, `SERVICE=keeper`, `NODE_ENV=production`, `LASNA_RPC_URL`, `KEEPER_PRIVATE_KEY` (the keeper wallet's key only). |
| Worker         | `KEEPER_ADDRESS=<keeper address>` (public). Health then shows the keeper and its balance and turns degraded below 0.1 lREACT. The worker and API still hold no key.                   |
| Local, by hand | `pnpm keeper --once` drains what is due now from `.secrets/keystores/keeper` (`pnpm wallet:new keeper` creates it); without `--once` it keeps polling.                                |

Optional keeper variables: `KEEPER_POLL_MS` (60000), `KEEPER_MAX_TX_PER_HOUR` (12), `KEEPER_MIN_BALANCE_WEI`
(1e17). Fund the keeper with `pnpm fund:lreact <keystore> 0.01 --to <keeper address>`.
The public deployment runs with `KEEPER_MAX_TX_PER_HOUR=40`; at the default of 12 a busy campaign stalls expiry runs until the cap resets, and below 0.1 lREACT the keeper stops sending. Separately, each merchant can register at most 10 invoices per UTC day (`RegistrationRateLimited`), so long campaigns rotate merchant wallets.

## 4. Health thresholds

The health page and `/api/v1/public/health` report **unknown** when a sample is missing or older than two
minutes; they never show green without data. Degraded: fewer than ten estimated operations of runway, intake
paused, no cron wakeup for 30 minutes while cron is on, a keeper below 0.1 lREACT while cron is off, or a
block more than five minutes old. Critical: any debt, fewer than
three estimated operations, missing subscriptions, an incident flag, or an escrow balance below recorded
liabilities.

## 5. Recovery

| Symptom                                                       | Action                                                                                                                                                                                                           |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "The automation has insufficient network funds" or debt shown | Send native currency to the contract (Health page, "Fund contract"), then "Cover debt" (`coverDebt`).                                                                                                            |
| Invoices stay in PREPARING; escrow shows no new events        | Check the callback proxy for `CallbackFailure` events addressed to the escrow (topic1). If present, run `pnpm contracts:callback-gas` and, if any limit is low, `--apply`. Then retry or re-register.            |
| Operation `NeedsAttention`                                    | After funding, the merchant, the depositor or the operator calls `retryOperation(opId)`. If the manual budget is spent, the operator calls `grantRetryBudget(opId)` and then retries. The payload cannot change. |
| Applied on the escrow but not acknowledged on Lasna           | Anyone calls `reemitOperationResult(opId)` on the escrow. No tokens move.                                                                                                                                        |
| Deposit event not observed                                    | Anyone calls `reemitDeposit(depositId)` on the escrow. No tokens move.                                                                                                                                           |
| Invariant or finality conflict                                | Operator calls `setIntakePaused(true)`. Existing liabilities are untouched. Publish an incident note; deploy a fixed version separately after review.                                                            |

Never sweep or migrate escrowed tokens: the contracts have no function for it, by design.

## 6. Evidence and the run campaign (spends test funds)

The specification's gate is 40 live runs in fixed cohorts. `pnpm campaign:live` reads the records already in
`evidence/runs`, prints what each cohort still needs, checks the funding for it, and writes
`evidence/CAMPAIGN.md` (denominator, failures, timings, race winners). Add `--run` to execute only the missing
runs, one at a time through `smoke:live`; `--max <n>` limits a session. It stops cleanly at the first preflight
refusal, so rerun it after funding and it continues. Races alternate the broadcast order toward the network with
fewer wins, and each record states the order in `conditions.broadcastOrder`.

```bash
pnpm campaign:live              # plan and funding check only, sends nothing
pnpm campaign:live --run        # runs what is missing; spends test funds
```

Single scenarios:

```bash
pnpm smoke:live --scenario all --campaign 1   # one pass of every live scenario, writes evidence/runs/*.json
pnpm evidence:verify                          # re-reads every transaction from public RPC and recomputes allocations
```

Each record contains transaction hashes, block numbers and hashes, decoded event fields, balances before and
after, observer timings and gas. `callback-recovery` is not part of `--scenario all`: run it on its own
(`pnpm smoke:live --scenario callback-recovery`) with `DEPLOYER_KEYSTORE_PATH` set. It induces one real delivery
failure by having the owner lower the Release callback gas limit below the proxy overhead, checks that the funds
stay in escrow, restores the limit (also when the run fails) and has anyone request the same recorded release
again; the merchant must receive the amount exactly once. Commit every record, failed ones included: the
campaign denominator counts them and the proof page labels them failed. `evidence:verify` reports a failed
record as FAIL by design; a passed record must verify as PASS before it is committed.

## 7. Backups and rollback

Create an authenticated encrypted snapshot with `pnpm db:backup --file .private/backups/2026-12-04.enc.json`.
The command uses `DATABASE_URL` and `DATA_ENCRYPTION_KEY`; keep the encryption key separately. It uses a
repeatable-read transaction and stores every column as text so integer amounts retain their exact precision.
The output is created exclusively and cannot overwrite an existing backup.

For a restoration drill, create a new database, point `DATABASE_URL` at it and run `pnpm db:migrate`.
Then set `RESTORE_DATABASE_URL` to that same new database and run
`pnpm db:restore --file .private/backups/2026-12-04.enc.json` with the original encryption key.
Restore refuses a schema mismatch or any populated target table; it never truncates existing data.
The database test suite verifies a real encrypted backup/restore, wrong-key rejection, exact large amounts,
and refusal to overwrite populated data. Reconcile the worker against canonical chain events before exposing
restored records. A metadata snapshot cannot override an on-chain decision.

Back up PostgreSQL nightly and before each migration, and test a restore. The web and API can be rolled back
independently of the chain: on-chain decisions do not depend on them. The projection is derived from indexed chain
events by a pure function, so it can be recomputed; the worker's pipeline tests re-project from stored events.

### Recover an invoice while the application is offline

`pnpm invoice:recover --invoice 0x<invoice-id>` reads the coordinator terms and canonical coordinator/escrow
logs directly from the manifest's three RPC endpoints. It requires neither the API nor a database or signing
key. The JSON report under `.private/recovery` includes immutable terms, deposits, decisions, applied
operations, allocation amounts and source transactions. RPC history must reach the deployment block.
Included logs may reorganize; repeat the read before relying on a pending outcome.

After the app is available, sign in with the merchant wallet and choose **Invoices → Import invoice**.
The import verifies ownership, the invoice ID and the deployment's terms hash from the coordinator. Concurrent
requests recover one record; another wallet cannot import it. Canonical indexed events reconstruct totals
and receipts. An existing invoice is returned without moving it between workspaces. Original private metadata
and old public links require a database backup; they cannot be derived from a chain commitment.

## 8. Troubleshooting

- **Scripts cannot reach the RPC endpoints behind an HTTP proxy** (`getaddrinfo ENOTFOUND`): Node does not read
  proxy variables by default. Run with `NODE_USE_ENV_PROXY=1` (Node 22.21 or newer), for example
  `NODE_USE_ENV_PROXY=1 pnpm contracts:deploy --dry-run`.
- **Create wallets** with `pnpm wallet:new <name>` (encrypted keystore, only the address is printed), then fund the
  addresses with test tokens.
- **Preflight failures** from `contracts:deploy` and `smoke:live` list exactly which wallet needs which token and
  nothing is sent until they pass.
- **Callbacks "not delivered"**: first check the destination callback proxy, not the escrow. A failed
  callback is an internal call that reverted, so the escrow address shows no transaction. The proxy emits
  `CallbackFailure(address,bytes)` (topic0 `0xc8313f69...`, topic1 the escrow). The relayer sends each
  delivery with the callback gas limit as the whole transaction gas, and the proxy keeps about 178k of it
  (measured December 2026 by simulating failed deliveries with more gas: prepare needed about 389k, close
  about 345k). `CALLBACK_GAS` in `packages/shared/src/chains.ts` and the coordinator defaults include that
  overhead; `test/unit/CallbackGas.t.sol` fails if a default gets too small.
- **The coordinator runs out of lREACT while idle**: Lasna blocks are about one second, so Cron100 fires about
  every 100 seconds and each tick is billed (about 0.6 lREACT per hour measured on 2026-12-03). Once reserves
  are gone and debt appears, the coordinator reacts to nothing. Check with `pnpm contracts:cron`; switch it off
  between runs with `pnpm contracts:cron off` and on with `pnpm contracts:cron on` (fund first: switching on
  covers the debt). With cron off, decisions, releases, refunds and acknowledgements still happen at once;
  automatic retries and the close after expiry or cancellation run through the keeper (section 3), or anyone
  calling `processDue`.
- **`processDue` sent with a gas estimate does nothing**: it loops only while `gasleft()` is above 350k, so
  `eth_estimateGas` returns a limit at which the loop never runs, and the transaction succeeds without work.
  Give it the probed gas plus 350k (the keeper does this) or a fixed 1.5M.
- **`getCallbacks(txHash)` on the system contract returns an empty array** for every contract on Lasna,
  including healthy ones, so it does not show whether a callback was delivered.
