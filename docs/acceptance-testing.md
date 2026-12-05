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

## Real wallet pass on the hosted site (MetaMask or Rabby)

Every automated browser run injects a test wallet into the page. This pass uses a real extension against
https://tallyback-chi.vercel.app to catch what an injected wallet cannot: the extension picker, network prompts,
the sign-in message as the extension shows it, rejections and account switches. It takes about 15 minutes and
spends about 0.15 lREACT and 1 test USDC.

**Set up (once).**

1. Use two browser profiles, one for the merchant and one for the payer, each with MetaMask or Rabby. Create a
   fresh account in each; do not import the repository's test keys.
2. Networks. The app asks the extension to add them when it first switches; to add them by hand:

   | Network          | Chain ID | RPC                          | Symbol | Explorer                     |
   | ---------------- | -------- | ---------------------------- | ------ | ---------------------------- |
   | Reactive Lasna   | 5318007  | https://lasna-rpc.rnk.dev/   | lREACT | https://lasna.reactscan.net  |
   | Base Sepolia     | 84532    | https://sepolia.base.org     | ETH    | https://sepolia.basescan.org |
   | Unichain Sepolia | 1301     | https://sepolia.unichain.org | ETH    | https://sepolia.uniscan.xyz  |

3. Fund the merchant with about 0.2 lREACT on Lasna (registration costs about 0.07; the Lasna RPC wants 0.13
   available for the send): `pnpm fund:lreact deployer 0.002 --to <merchant address>`, or send Base Sepolia
   ETH from the merchant account to the faucet `0x2afaFD298b23b62760711756088F75B7409f5967`.
4. Fund the payer with a little Base Sepolia ETH (0.001 is plenty) and test USDC from
   https://faucet.circle.com/ (choose Base Sepolia).

**Run.**

| Step                | Merchant or payer action                                                                                    | Pass when                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Pick the wallet     | Merchant: open `/connect`, choose Browser wallet. With both MetaMask and Rabby installed, pick each in turn | The picker lists the installed extensions by name; the chosen one opens                                             |
| Sign in             | Sign the sign-in message                                                                                    | The extension shows domain `tallyback-chi.vercel.app` and your address; no transaction is requested; Overview opens |
| Reject once         | Start a sign-in again and reject it in the extension                                                        | A clear "rejected" message, nothing half-signed, and signing in again works                                         |
| Register            | Invoices, New invoice, 1 USDC, both networks, Review terms, Switch network, Sign and register               | The extension switches to (or offers to add) Reactive Lasna; the invoice reaches "Invoice ready" in under a minute  |
| Pay                 | Payer profile: open the link, Browser wallet, choose Base Sepolia, Switch network, Approve 1 USDC           | The approval shows exactly 1 USDC to the escrow `0x3855…1065`, not an unlimited allowance                           |
| Deposit             | Wait for "Approval confirmed. Now sign the deposit.", then Deposit                                          | "Payment settled." within about 10 seconds; the receipt opens and links to the explorer                             |
| Merchant view       | Merchant: reload the invoice                                                                                | Paid, and the merchant account holds 1 more USDC on Base Sepolia                                                    |
| Switch account      | In the merchant extension, switch to another account                                                        | The app notices: it asks to sign in again instead of showing the first account's data                               |
| Wrong network guard | Payer: switch the extension to Lasna by hand on the checkout                                                | Checkout offers Switch network and never sends a deposit to the wrong chain                                         |

Write the date, extension and version, and any step that failed (with a screenshot) into the table below.

| Date | Extension and version | Result | Notes |
| ---- | --------------------- | ------ | ----- |
|      |                       |        |       |

## Update, 5 December 2026

- **Live campaign complete: 40 of 40 planned runs pass** (`evidence/CAMPAIGN.md`). Failed and preflight-failed attempts remain listed; the counted records re-read from chain with `pnpm evidence:verify`.
- **Hosted end-to-end run recorded on the public deployment** with two injected test wallets paying one 1 USDC invoice from Base Sepolia and Unichain Sepolia: one deposit was accepted, the other refunded, and the merchant showed Paid only after the release confirmed. It is a scripted browser run, not a real-extension pass.
- **`/guide`** is a how-to-use page with live readiness, a no-wallet proof path and a funded-wallet path.
- **Keeper:** the transactions-per-hour cap was raised to 40 and the keeper wallet topped up; it needs lREACT to keep running. Each merchant may register 10 invoices per UTC day (`RegistrationRateLimited`).
- **Wallet fix (MetaMask 4100):** when the wallet answers 4100 (site not authorised), the app re-requests site access, skips a redundant network switch and shows the wallet's real message instead of "could not switch networks". The real-extension pass is still the user's to record in the table below.
- **Demo video** (about 2.5 minutes, narrated, built from the hosted-app capture) is described in `docs/demo-video.md`. Waiting time is sped up and marked on screen.

## Work still outstanding

- Finish the devnet deployment-suite rerun and the full browser suite after execution-environment access is restored. The API and worker database-backed suites now pass.
- Acceptance gaps from the supplied specification are recorded below; do not treat the specification's definition of done as achieved.
- Repeat the live pass after any further change; the 5 December update above covers the current deployment.
- Cron stays off on the public deployment because every tick is billed; a keeper service (runbook, section 3) calls `processDue` only when an expiry, close or retry is due. It drained the backlog of overdue work on 2026-12-04 and needs lREACT top-ups to keep running.
- The real-wallet pass above has not been recorded yet.
- The wallet dependency graph emits an existing webpack dynamic-dependency warning in `ox/tempo`; review separately if changing wallet dependencies. It is distinct from application test failures.
- The product remains testnet-only and unaudited; contract tests do not constitute an audit.

## Acceptance gaps from the supplied specification

| Area                                                        | Assessment and remaining proof                                                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Onboarding and invoice composition                          | Real database-backed authentication, tenant isolation and draft/idempotency tests passed. Contract activation and validation tests passed. Final browser coverage remains pending.                                                                                 |
| Checkout, settlement, duplicate and partial/excess handling | Local contract/scenario checks passed on both chains. Full browser-to-database checkout needs rerunning. Existing live records were inspected as repository artifacts, not independently reverified during this task.                                              |
| Automatic expiry                                            | Local timestamp/cron and cancellation race tests passed. Public cron stays off; the keeper service runs due expiries, closes and retries instead and shows its wallet and balance on the Health page.                                                              |
| Recovery and accounting                                     | Local callback recovery, replay, conservation and liability invariants passed. Real database-backed indexer reorg/restart, signed webhook retry and recovered invoice accounting checks passed.                                                                    |
| Evidence campaign                                           | `pnpm campaign:live` tracks the 40-run target by cohort in `evidence/CAMPAIGN.md`, generated from the records. Both race winner directions are recorded. The gate stays incomplete until the remaining runs are funded and run; the manual baseline is still open. |
| Documents, API and webhooks                                 | API tests passed for actual PDF invoice/receipt content, SDK operations and signed webhook delivery. Final browser/PDF visual checks and a real verified public webhook receiver remain acceptance checks.                                                         |
| Health                                                      | Misleading healthy states fixed; subscription, cron and queue diagnostics exposed. Live funding/debt/retry transactions were not sent during this task.                                                                                                            |
| Visual craft                                                | Fixed navigation and neutral component styling were browser-tested. The required light default is now implemented; its final accessibility and full browser regression checks remain pending.                                                                      |
| Backend independence                                        | Local backend-offline scenario passed. Public autonomy and restart reconciliation need fresh live verification rather than relying on existing files.                                                                                                              |
| Recovery/export continuity                                  | Owner-only chain import and independent RPC reconstruction implemented; five real integration checks passed. Encrypted backup/restore with metadata and exact amount preservation passed. Final browser import check is added but pending execution.               |
| Release and submission                                      | Fresh clone, public mobile/incognito checks, load targets, current security/dependency/secret scans, live measurement re-verification, demo film and submission artifacts were not completed in this review.                                                       |

The original specification remains local and is not staged or committed by this work. These are implementation/verification outcomes for operators, not a reproduction of the private product brief.
