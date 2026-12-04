import type { Metadata } from "next";
import { PublicShell } from "../../components/site";
import { SOURCE_URL } from "../../lib/links";

export const metadata: Metadata = {
  title: "Privacy",
  description: "What Tallyback stores and what is public on the blockchain.",
};

const H2 = ({ children }: { children: string }) => (
  <h2 className="mt-10 text-xl font-semibold">{children}</h2>
);

export default function PrivacyPage() {
  return (
    <PublicShell>
      <article className="mx-auto w-full max-w-3xl px-4 py-10 sm:py-14 [&_p]:mt-3 [&_p]:leading-relaxed [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5 [&_a]:text-green [&_a]:underline">
        <h1 className="text-4xl font-semibold tracking-tight">Privacy</h1>
        <p className="text-lg text-ink-2">
          Tallyback is a testnet project. It handles no real money and asks for no identity
          documents. This page says what it keeps.
        </p>

        <H2>What is public on the blockchain</H2>
        <p>
          Wallet addresses, amounts, invoice identifiers and transaction hashes are public once a
          transaction is sent. They cannot be erased by us or anyone else. Invoice titles, customer
          names and notes are never written to the blockchain, only a hash of the commercial terms
          is.
        </p>

        <H2>What we store for merchants</H2>
        <ul>
          <li>Your wallet address and the workspace you create.</li>
          <li>
            Invoice details you enter: reference, title, optional note, merchant display name and
            line items.
          </li>
          <li>API keys as one-way hashes, and webhook signing secrets encrypted at rest.</li>
          <li>
            Webhook delivery attempts and response status codes (not response bodies), kept for 30
            days.
          </li>
          <li>
            Short-lived sign-in sessions: they expire after 24 hours without use and at most 7 days
            after sign-in.
          </li>
        </ul>

        <H2>What we store for payers</H2>
        <p>
          Nothing that identifies you beyond what the blockchain already shows. Opening a payment
          link requires no account. Your browser keeps the transaction hash of a payment you
          started, in local storage on your own device, so the page can resume. You can clear it
          from the page or from your browser.
        </p>

        <H2>Logs</H2>
        <p>
          Server logs contain request identifiers, routes, status codes and timings. They do not
          contain keys, secrets or invoice contents. We do not use advertising or cross-site
          tracking, and there are no analytics scripts on these pages.
        </p>

        <H2>Third parties</H2>
        <ul>
          <li>
            Public blockchain RPC providers receive the requests your wallet and our servers make to
            read and send transactions.
          </li>
          <li>Your wallet software and, if you use it, WalletConnect handle your connection.</li>
          <li>Block explorers receive a request when you follow a transaction link.</li>
        </ul>

        <H2>Deleting data</H2>
        <p>
          Merchants can ask for private invoice metadata to be deleted by opening an issue in the{" "}
          <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">
            project repository<span className="sr-only"> (opens in a new tab)</span>
          </a>
          . Public blockchain records cannot be deleted.
        </p>

        <p className="mt-10 text-sm text-ink-3">
          This page describes the behaviour of the software. It is not legal advice and makes no
          claim of regulatory compliance.
        </p>
      </article>
    </PublicShell>
  );
}
