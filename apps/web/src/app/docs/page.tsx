import type { Metadata } from "next";
import Link from "next/link";
import { PublicShell } from "../../components/site";
import { SOURCE_URL } from "../../lib/links";
import { serverGet } from "../../lib/server";
import type { Deployment } from "../../lib/queries";
import { usdc } from "../../lib/format";

export const metadata: Metadata = {
  title: "Documentation",
  description: "How Tallyback works, the API quickstart, guarantees, limits and recovery.",
};
export const dynamic = "force-dynamic";

const toc = [
  ["start", "Getting started"],
  ["guarantees", "What is guaranteed"],
  ["api", "API quickstart"],
  ["webhooks", "Webhooks"],
  ["contracts", "Contracts"],
  ["limits", "Limits"],
  ["recovery", "Recovery"],
  ["source", "Source and deployment"],
] as const;

function Code({ children, label }: { children: string; label: string }) {
  return (
    <pre
      aria-label={label}
      tabIndex={0}
      className="mono my-3 overflow-x-auto rounded-[10px] border border-line bg-sunken p-4 text-sm leading-relaxed"
    >
      {children}
    </pre>
  );
}
const H2 = ({ id, children }: { id: string; children: string }) => (
  <h2 id={id} className="mt-12 scroll-mt-24 text-2xl font-semibold tracking-tight">
    {children}
  </h2>
);

export default async function DocsPage() {
  const dep = await serverGet<Deployment>("/public/deployment", 0);
  return (
    <PublicShell>
      <div className="mx-auto grid w-full max-w-6xl gap-10 px-4 py-10 sm:px-6 sm:py-14 grid-cols-[minmax(0,1fr)] lg:grid-cols-[14rem_minmax(0,1fr)]">
        <nav aria-label="On this page" className="lg:sticky lg:top-24 lg:self-start">
          <p className="mb-2 text-sm font-semibold">On this page</p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 lg:block lg:space-y-1">
            {toc.map(([id, t]) => (
              <li key={id}>
                <a
                  className="inline-block py-1.5 text-[15px] text-ink-2 hover:text-ink hover:underline"
                  href={`#${id}`}
                >
                  {t}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <article className="max-w-3xl [&_p]:mt-3 [&_p]:leading-relaxed [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5 [&_ol]:mt-3 [&_ol]:list-decimal [&_ol]:space-y-2 [&_ol]:pl-5 [&_a]:text-green [&_a]:underline [&_a]:underline-offset-4">
          <h1 className="text-4xl font-semibold tracking-tight">Documentation</h1>
          <p className="text-lg text-ink-2">
            Tallyback lets a merchant publish one USDC invoice that can be paid on Base Sepolia or
            Unichain Sepolia. Everything here is testnet only.
          </p>

          <H2 id="start">Getting started</H2>
          <h3 className="mt-5 text-lg font-semibold">As a merchant</h3>
          <ol>
            <li>
              Open <Link href="/connect">the workspace</Link>, connect a wallet and sign the free
              sign-in message.
            </li>
            <li>
              Create an invoice: an amount from 1 to 100,000 USDC, an expiry, and a receiving wallet
              for each network you accept.
            </li>
            <li>
              Review the terms and sign the registration with your wallet. It is sent to the
              settlement coordinator on Reactive Lasna, which needs a little lREACT for fees.
            </li>
            <li>
              Wait until the invoice shows as ready, then copy the payment link. The link works only
              after both networks confirm their escrow is open.
            </li>
          </ol>
          <h3 className="mt-5 text-lg font-semibold">As a payer</h3>
          <p>
            Open the link, choose the network where you hold USDC, approve the exact amount and
            deposit. You need Circle test USDC and a little test ETH on that network. Your deposit
            sits in an escrow contract until the settlement coordinator decides. If another deposit
            settles first, yours goes back to the wallet that sent it, on the same network.
          </p>

          <H2 id="guarantees">What is guaranteed</H2>
          <ul>
            <li>
              <strong>One winner.</strong> The coordinator commits the first qualifying deposit it
              sees for an invoice. A committed decision never changes.
            </li>
            <li>
              <strong>Fixed recipients.</strong> The merchant wallet per network is part of the
              terms the merchant signed. Refunds go only to the depositing wallet. Neither this
              website nor its server can redirect funds.
            </li>
            <li>
              <strong>No bridge.</strong> Each deposit is released or refunded on the network where
              it was made.
            </li>
            <li>
              <strong>The server cannot decide.</strong> The web app and API read the chains and
              prepare unsigned transactions. They hold no keys that can move deposits.
            </li>
            <li>
              <strong>Status follows receipts.</strong> A payment is shown as settled only after the
              release is confirmed on the destination network.
            </li>
          </ul>
          <p>
            Not guaranteed: availability of the public testnets, speed, or that the Reactive network
            stays funded. These contracts have not been audited and must not hold real funds.
          </p>

          <H2 id="api">API quickstart</H2>
          <p>
            Create a key under <Link href="/app/settings/developers">API keys and webhooks</Link>.
            Keys are scoped and can read and draft invoices. They cannot register, cancel or move
            funds: only your wallet can. Send the key as a bearer token. The{" "}
            <a href="/openapi.json">OpenAPI document</a> describes every route.
          </p>
          <Code label="List invoices with curl">{`curl -H "Authorization: Bearer $TALLYBACK_API_KEY" \\
  "$TALLYBACK_ORIGIN/api/v1/workspaces/$WORKSPACE_ID/invoices?status=PAID&limit=25"`}</Code>
          <p>
            Create a draft with the typed SDK from this repository (
            <span className="mono">packages/sdk</span>). Reusing the same idempotency key returns
            the original draft instead of creating a second one.
          </p>
          <Code label="Create a draft with the SDK">{`import { createTallyback, newIdempotencyKey } from "@tallyback/sdk";

const tb = createTallyback({ baseUrl: process.env.TALLYBACK_ORIGIN!, apiKey: process.env.TALLYBACK_API_KEY! });
const key = newIdempotencyKey();
const draft = await tb.createDraft(workspaceId, input, key);
// draft.registrationTransaction is unsigned: the merchant's wallet signs and sends it.`}</Code>

          <H2 id="webhooks">Webhooks</H2>
          <p>
            Each delivery is a JSON event with a stable event id. Retries and redeliveries reuse the
            id, so make your handler idempotent. The signature header is{" "}
            <span className="mono">Tallyback-Signature: t=&lt;unix&gt;,v1=&lt;hex&gt;</span> where
            v1 is the HMAC-SHA256 of <span className="mono">t + &quot;.&quot; + rawBody</span> using
            your endpoint secret. Reject timestamps more than five minutes old.
          </p>
          <Code label="Verify a webhook">{`import { verifyWebhook } from "@tallyback/sdk";

const result = verifyWebhook([currentSecret, previousSecret], rawBody, req.headers["tallyback-signature"]);
if (!result.ok) return res.status(400).end(result.reason);`}</Code>
          <p>
            After you rotate a secret, the previous one also verifies for one hour so receivers can
            switch without downtime. Failed deliveries are retried after 30 seconds, 2 minutes, 10
            minutes, 1 hour, 6 hours and 24 hours. Endpoints must be public https URLs on port 443.
          </p>
          <p>
            An <span className="mono">invoice.settlement_review</span> event means a previously
            reported chain event was reorganised away. A delivered webhook cannot be recalled, so
            this event tells you to re-check.
          </p>

          <H2 id="contracts">Contracts</H2>
          <ul>
            <li>
              <strong>InvoiceCoordinator</strong> on Reactive Lasna holds invoice terms, subscribes
              to escrow events, commits the single decision and asks each escrow to carry it out.
            </li>
            <li>
              <strong>InvoiceEscrow</strong> on each payment network holds deposits, accepts
              instructions only from that network&apos;s Reactive callback proxy, and rebuilds and
              checks every instruction before moving tokens.
            </li>
          </ul>
          {dep ? (
            <ul>
              {dep.contracts.map((c) => (
                <li key={`${c.role}${c.chainId}`}>
                  {c.role} on {c.network}:{" "}
                  <a
                    className="mono break-all"
                    href={c.explorerAddressUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {c.address}
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p>
              The live deployment addresses are unavailable right now. They are listed on the{" "}
              <Link href="/proof#contracts">proof page</Link> when the API responds.
            </p>
          )}
          <p>
            The contracts have no upgrade path and no function that sweeps tokens to an
            administrator. Their source is in the{" "}
            <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">
              repository<span className="sr-only"> (opens in a new tab)</span>
            </a>{" "}
            under <span className="mono">packages/contracts</span>.
          </p>

          <H2 id="limits">Limits</H2>
          {dep ? (
            <ul>
              <li>
                Invoice amount: 1 to 100,000 USDC. A single deposit may be as small as one base unit
                (0.000001 USDC).
              </li>
              <li>
                Expiry: between {Math.round(dep.limits.minDurationSeconds / 60)} minutes and{" "}
                {Math.round(dep.limits.maxDurationSeconds / 86400)} days from registration.
              </li>
              <li>
                At most {dep.limits.maxActiveInvoices} invoices can be active on the coordinator at
                once, and {dep.limits.maxRegistrationsPerDay} registrations per day.
              </li>
              <li>
                At most {dep.limits.maxDepositsPerInvoicePerChain} deposits per invoice per network,
                and {usdc(dep.limits.maxLiabilityRawPerChain)} of total liability per escrow.
              </li>
            </ul>
          ) : (
            <p>Limits are read from the deployed manifest and are unavailable right now.</p>
          )}
          <p>
            Partial deposits are returned in full and never combined. A deposit larger than the
            amount due settles the invoice and the excess is returned separately. Network fees are
            not refunded.
          </p>

          <H2 id="recovery">Recovery</H2>
          <p>
            A decision is recorded on the coordinator before any funds move. If delivery to a
            network fails, for example because the Reactive automation ran out of funds, the funds
            stay in escrow and the decision does not change. The same recorded action can be
            requested again.
          </p>
          <ol>
            <li>
              The coordinator retries automatically up to six times with backoff of 30 seconds,
              doubling, capped at 15 minutes.
            </li>
            <li>
              After that the operation is marked as needing attention. The merchant, the depositing
              wallet or the operator can call <span className="mono">retryOperation</span> (up to
              three manual attempts, at least one minute apart, and once per 15 minutes per caller).
              The app offers this as &quot;Retry the recorded action&quot; on the payment page.
            </li>
            <li>
              If the contract is short of funds, anyone can send native currency to it.{" "}
              <span className="mono">coverDebt</span> settles outstanding debt. The{" "}
              <Link href="/app/health">health page</Link> shows balances, reserves and debt.
            </li>
            <li>
              If an instruction was applied but its acknowledgement was missed,{" "}
              <span className="mono">reemitOperationResult</span> on the escrow repeats the
              acknowledgement without moving funds again.
            </li>
          </ol>
          <p>
            A retry never changes the amount, recipient or winner. It can only deliver what was
            already decided, and an applied operation can never apply twice.
          </p>

          <H2 id="source">Source and deployment</H2>
          <p>
            The source, build and local development instructions are in the{" "}
            <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">
              repository README<span className="sr-only"> (opens in a new tab)</span>
            </a>
            . Recorded testnet runs with transaction receipts are on the{" "}
            <Link href="/proof">proof page</Link>.
          </p>
        </article>
      </div>
    </PublicShell>
  );
}
