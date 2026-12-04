# Security

Tallyback is **testnet software, not audited, and must not hold real funds.** Mainnet chains are not
configured anywhere in this repository and the API refuses to start against anything but the testnet
allowlist.

## Reporting a vulnerability

Open a private security advisory on the GitHub repository ("Security" tab, "Report a vulnerability"). Please
do not open a public issue for anything that could let someone move or lock funds, bypass authentication, or
read another merchant's data. Include the commit, steps to reproduce and the effect you observed. There is
no bounty. You will get an acknowledgement; there is no guaranteed response time.

## What the design protects

- **Decisions are on chain.** Only the `InvoiceCoordinator` on Reactive Lasna decides which deposit settles an
  invoice. The web app, API, database, Redis and webhook workers can display, index, prepare unsigned
  calldata and notify. They hold no key that can move deposits.
- **Escrows obey one caller.** `InvoiceEscrow` accepts instructions only from its network's Reactive callback
  proxy, only for the registered coordinator, and rebuilds and checks the payload hash of every instruction.
- **Fixed destinations.** Release goes to the recipient signed by the merchant; refunds go to the wallet that
  deposited. No function redirects funds or sweeps tokens to an administrator. The contracts are not
  upgradeable.
- **Bounded work.** Retries are capped (six automated, three manual), queues are bounded, and deposit count and
  liability per escrow are capped.

## Web and API controls

Sign-In With Ethereum (EOA only), short-lived server-side sessions (24 h idle, 7 d absolute), a CSRF
double-submit token plus Origin checks on every cookie-authenticated write, scoped API keys stored as hashes,
webhook secrets encrypted at rest and signed deliveries, SSRF-safe webhook delivery (public https only, DNS
re-checked, no redirects), strict CSP and security headers, input size limits, parameterised SQL, rate limits.

## Known limitations

- No third-party audit. Slither results are triaged in `docs/security/slither-triage.md` and Mythril results in
  `docs/security/static-analysis-triage.md`; adversarial fuzz tests are in `packages/contracts/test/fuzz/Adversarial.t.sol`.
- Reactive's delivery behaviour on the public testnet can change; funds stay in escrow if delivery fails and
  the recorded action can be retried (see `docs/runbook.md`).
- CI actions are referenced by major version tag. Pin them to commit SHAs (Dependabot is configured) before
  relying on CI for anything sensitive.
- Redis is used only for rate limiting. Without `REDIS_URL` the API limits requests in memory, which is
  correct only for a single API instance.
- Public chain data (addresses, amounts, hashes) cannot be erased.
