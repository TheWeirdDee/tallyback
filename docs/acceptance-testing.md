# Acceptance testing and review — 4 December 2026

The requirements baseline is the supplied product specification, `README.md` and `docs/architecture.md`. The private specification is ignored by Git. This is a targeted UI and health review with broad contract verification and an acceptance-gap assessment, not a claim that every product requirement has passed.

## Changes

- Desktop workspace navigation and header stay in place while the content scrolls. Navigation scrolls independently on short screens. Mobile menus have a bounded scroll area. Print layouts remain unbounded.
- Neutral charcoal surfaces, neutral borders and neutral selected states replace green card outlines, broad green fills and the landing-page glow. Small green status labels remain. Checkout retains a visible selected network and keyboard focus indicator.
- The health layout uses two columns at medium widths and three on wide screens.
- Coordinator diagnostics expose subscription confirmation, automatic wakeups, the last confirmed wakeup, queued retries and scheduled invoice processing.
- Unconfirmed subscriptions, unreadable debt and an unavailable funding estimate no longer produce a healthy chain status.
- Overall status now accounts for absent/stale indexer checkpoints and open projection incidents.
- A coordinator with intentionally disabled cron requires the four payment subscriptions, rather than incorrectly requiring the disabled cron subscription.
- Public health stops presenting cached success after a failed refresh. The dedicated health page shows one error message rather than two copies.
- Zero, negative and malformed contract-funding amounts are rejected before requesting a wallet transaction. Missing contract addresses and indexer lag display as unknown. Operation coverage describes contract balance plus reserves.
- The default theme now uses light neutral surfaces with accessible dark semantic accents, as required by the product specification. The final light-theme browser/accessibility rerun is pending.
- Invoices can be imported from verified coordinator terms by their wallet owner. Import checks the invoice ID and terms hash, tolerates concurrent repeat requests, preserves workspace ownership and reconstructs accounting from canonical events.
- `pnpm invoice:recover` reconstructs terms, decisions, deposits and applied operations directly from RPC without the API, database or a signing key.
- `pnpm db:backup` and `pnpm db:restore` provide authenticated encrypted snapshots and refuse restoration into populated or mismatched databases. A real restoration test preserves private metadata and large numeric amounts exactly.
- The isolated transport serializes cron and observations from the system account to prevent nonce collisions. Devnet integration files run sequentially with explicit deployment/RPC timeouts.
- A load acceptance test now exercises 100 concurrent public reads and 10 concurrent identical draft creates, records actual p50/p95 timings under `.private/load`, and asserts one idempotent resource. Its execution is pending; no performance result is claimed.

## Results from this review

| Check                                                           | Result                                                                                                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foundry unit, fuzz and invariant suite                          | 111 passed, zero failures; fuzz runs 1,000; invariant runs 256 with 25,600 calls                                                                                                                  |
| Shared amounts, projection, protocol, status and security tests | 60 passed                                                                                                                                                                                         |
| Web formatting, deposit status and wallet-error tests           | 12 passed                                                                                                                                                                                         |
| API integration and regression tests                            | 49 passed, including authentication, signed webhooks, SDK and five recovery checks                                                                                                                |
| Worker integration and regression tests                         | 14 passed, including restart, reorg, outbox retry and subscription checks                                                                                                                         |
| Encrypted database backup/restore                               | Passed against two real migrated PostgreSQL databases; wrong key and populated target rejected                                                                                                    |
| Devnet scenario/deployment suite                                | Cron/observer nonce race fixed; scenario checks passed on rerun. Two deployment tests hit the former 5-second timeout; sequential execution and 120-second limits added. Final full rerun pending |
| Ten isolated blockchain scenarios                               | All passed; records in `.dev/evidence`                                                                                                                                                            |
| Workspace TypeScript checks                                     | Passed; final verification recorded in the task response                                                                                                                                          |
| ESLint and Prettier                                             | Passed; final verification recorded in the task response                                                                                                                                          |
| UI browser regressions                                          | Six passed for the earlier neutral dark build. Light default and import UI require a final browser rerun                                                                                          |
| Full database-backed Playwright suite                           | PostgreSQL is now provisioned locally. Final browser run is pending execution-environment access                                                                                                  |
| Existing live evidence                                          | All 10 records independently reverified against public RPC; 290 transaction reads                                                                                                                 |

The ten blockchain scenarios were normal Base payment, normal Unichain payment, competing deposits, partial then exact, excess, expiry, cancellation, event replay, backend offline and callback recovery. These used real application contracts on isolated Anvil chains with a simulated Reactive transport. They do not establish current public-network reliability.

## Repeat automated verification

Use Node 22.12+, pnpm 10.28+, Foundry and PostgreSQL 14+. Run from the repository root. Keep your usual app stopped on the local test ports before starting the complete suite.

On Windows, if Foundry is installed in its default directory and pnpm tries to download a different launcher:

```powershell
$env:Path = "$env:USERPROFILE\.foundry\bin;$env:Path"
$env:npm_config_manage_package_manager_versions = 'false'
```

Run the checks:

```powershell
pnpm lint
pnpm typecheck
pnpm contracts:test
pnpm --filter @tallyback/shared test
pnpm --filter @tallyback/web test
pnpm --filter @tallyback/api exec vitest run test/health.test.ts
pnpm --filter @tallyback/worker exec vitest run test/health-subscriptions.test.ts
pnpm --filter @tallyback/database exec vitest run test/backup.test.ts
pnpm --filter @tallyback/api exec vitest run test/recovery.test.ts
pnpm --filter @tallyback/api exec vitest run test/load.test.ts
pnpm smoke:local
pnpm --filter @tallyback/web exec playwright install chromium
pnpm --filter @tallyback/web test:ui
```

The UI suite starts its own development web server on port 3197 and checks health at 360, 768, 1024 and 1440 pixels, serious/critical accessibility violations, independent navigation scrolling, mobile menu operation, invalid funding and a recoverable API failure. Screenshots are saved under `apps/web/test-results/health-*.png`. If the exact Playwright browser is unavailable, `PW_CHROMIUM` can point to a compatible installed Chromium executable.

For the complete app pipeline, provide a local test PostgreSQL instance. If Docker is installed, the repository's documented example is:

```powershell
docker run -d --name tallyback-pg -e POSTGRES_USER=tallyback -e POSTGRES_PASSWORD=tallyback -e POSTGRES_DB=tallyback -p 5432:5432 postgres:16
pnpm test
pnpm test:e2e
```

Use a dedicated development database. The browser harness recreates `tallyback_e2e`; `pnpm dev` recreates `tallyback_dev`. For non-default local credentials set `TEST_DATABASE_URL` for integration tests and `DEV_DATABASE_ADMIN_URL` for the browser/dev harness. These tests must never point at a production database.

Run production compilation after the browser/dev server exits, because Next.js development and build processes share `.next`:

```powershell
pnpm --filter @tallyback/web build
```

To run UI checks against that production build instead of starting a development compilation:

```powershell
$env:UI_USE_BUILD = '1'
pnpm --filter @tallyback/web test:ui
```

## Manual end-to-end walkthrough

Start `pnpm dev` after PostgreSQL is available. Open `http://localhost:3000`. Use separate wallet/browser profiles for merchant and payers. The README describes local test accounts, RPC ports and test tokens. Local account keys are for the isolated harness only.

| Step            | Action                                                                                         | Required outcome                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Sign in         | Connect the merchant wallet and sign the sign-in message                                       | Workspace opens; no transfer is required for sign-in                                                               |
| Register        | Create a 2 USDC invoice accepting both networks, review terms and sign registration on Lasna   | Activating until both selected escrows acknowledge opening; only then is the payment link usable                   |
| Recover invoice | Choose Invoices → Import invoice, enter an owned on-chain invoice ID                           | Terms and ownership are verified from the coordinator; repeats return the same invoice; other wallets are rejected |
| Pay on Base     | Open the link as payer A, select Base, approve the exact amount and deposit                    | Deposit progresses through escrow/decision/settlement; Paid appears only after the merchant release is confirmed   |
| Reconcile       | Open payment details and the receipt, inspect explorer references                              | Merchant receives exactly 2 USDC on Base; receipt and application totals agree                                     |
| Pay on Unichain | Repeat with a fresh invoice and Unichain                                                       | Equivalent settlement and receipt on Unichain                                                                      |
| Duplicate race  | On a fresh invoice, submit from two payers on different networks before either sees settlement | Exactly one principal release; the other payer gets its full deposit back on its original network                  |
| Partial         | Pay 1 USDC toward a fresh 2 USDC invoice                                                       | Full 1 USDC refunded; invoice remains open; a later exact deposit can settle it                                    |
| Excess          | Deposit 3 USDC toward a fresh 2 USDC invoice using the checkout amount option                  | Merchant receives 2; payer receives 1 back on the same network; both operations reconcile                          |
| Cancel          | Cancel a fresh unpaid invoice and confirm the wallet transaction                               | Payment link stops accepting new payments after on-chain cancellation; existing liabilities still resolve          |
| Expire          | Let a fresh short-duration local invoice reach its deadline                                    | Checkout disables payment; expiry/close operations reconcile once processed                                        |
| Reject          | Reject approval, deposit or registration in the wallet                                         | Clear recoverable feedback; no success claim for the rejected transaction                                          |
| Recovery        | Use `pnpm smoke:local --scenario callback-recovery`                                            | Failed delivery leaves funds escrowed; retry applies the same decision once, never a second transfer               |
| Replay          | Use `pnpm smoke:local --scenario reemit-replay`                                                | Re-emitting or replaying a result never moves funds twice                                                          |
| Backend offline | Use `pnpm smoke:local --scenario backend-offline`                                              | Contract settlement proceeds without API/worker participation                                                      |
| Records         | Compare overview, invoices, payments, refunds and analytics after settlement                   | Confirmed principal, refunds and remaining escrow reconcile; no optimistic Paid status                             |
| Integrations    | Create/revoke an API key; configure a local webhook receiver; trigger an invoice event         | Secrets displayed once, revoked key rejected, signature validates, retries retain event identity                   |
| Layout          | Scroll a long health page at desktop width, then resize to 360 pixels                          | Sidebar stays in place on desktop; mobile menu works; no horizontal page overflow                                  |
| Health failure  | Block `/api/v1/public/health` in browser dev tools, then restore it and retry                  | Delayed/unknown error state, no retained healthy claim, successful recovery                                        |

The complete browser suite already covers registration, payment, duplicate races, wallet rejection, records, settings, API keys, webhooks, cancellation, receipts, links and accessibility against the local stack. A successful fixture-based UI run is not a substitute for that suite.

## Work still outstanding

- Finish the devnet deployment-suite rerun and the full browser suite after execution-environment access is restored. The API and worker database-backed suites now pass.
- Acceptance gaps from the supplied specification are recorded below; do not treat the specification's definition of done as achieved.
- Deploy the reviewed changes and repeat a live testnet acceptance pass. This task did not deploy or spend public-network funds.
- Automatic retry/close wakeups remain disabled on the documented public deployment while cron is off. Normal decisions still run, but unattended retry/expiry-close behavior needs cron enabled or an explicit `processDue` call. This requires an operational decision and test funding.
- The wallet dependency graph emits an existing webpack dynamic-dependency warning in `ox/tempo`; review separately if changing wallet dependencies. It is distinct from application test failures.
- The product remains testnet-only and unaudited; contract tests do not constitute an audit.

## Acceptance gaps from the supplied specification

| Area                                                        | Assessment and remaining proof                                                                                                                                                                                                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Onboarding and invoice composition                          | Real database-backed authentication, tenant isolation and draft/idempotency tests passed. Contract activation and validation tests passed. Final browser coverage remains pending.                                                                                         |
| Checkout, settlement, duplicate and partial/excess handling | Local contract/scenario checks passed on both chains. Full browser-to-database checkout needs rerunning. Existing live records were inspected as repository artifacts, not independently reverified during this task.                                                      |
| Automatic expiry                                            | Local timestamp/cron and cancellation race tests passed. Public cron is documented as off, so the unattended public expiry/retry gate remains incomplete. No public contract setting was changed.                                                                          |
| Recovery and accounting                                     | Local callback recovery, replay, conservation and liability invariants passed. Real database-backed indexer reorg/restart, signed webhook retry and recovered invoice accounting checks passed.                                                                            |
| Evidence campaign                                           | `evidence/runs` contains 10 passed scenario records. The specification targets 40 live runs with defined cohorts and both race winner directions. The full denominator, cohort coverage, summary statistics and manual baseline have not been demonstrated in this review. |
| Documents, API and webhooks                                 | API tests passed for actual PDF invoice/receipt content, SDK operations and signed webhook delivery. Final browser/PDF visual checks and a real verified public webhook receiver remain acceptance checks.                                                                 |
| Health                                                      | Misleading healthy states fixed; subscription, cron and queue diagnostics exposed. Live funding/debt/retry transactions were not sent during this task.                                                                                                                    |
| Visual craft                                                | Fixed navigation and neutral component styling were browser-tested. The required light default is now implemented; its final accessibility and full browser regression checks remain pending.                                                                              |
| Backend independence                                        | Local backend-offline scenario passed. Public autonomy and restart reconciliation need fresh live verification rather than relying on existing files.                                                                                                                      |
| Recovery/export continuity                                  | Owner-only chain import and independent RPC reconstruction implemented; five real integration checks passed. Encrypted backup/restore with metadata and exact amount preservation passed. Final browser import check is added but pending execution.                       |
| Release and submission                                      | Fresh clone, public mobile/incognito checks, load targets, current security/dependency/secret scans, live measurement re-verification, demo film and submission artifacts were not completed in this review.                                                               |

The original specification remains local and is not staged or committed by this work. These are implementation/verification outcomes for operators, not a reproduction of the private product brief.
