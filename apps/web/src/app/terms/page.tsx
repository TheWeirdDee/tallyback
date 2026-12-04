import type { Metadata } from "next";
import { PublicShell } from "../../components/site";
import { SOURCE_URL } from "../../lib/links";

export const metadata: Metadata = {
  title: "Terms",
  description: "Terms for using the Tallyback testnet demonstration.",
};

const H2 = ({ children }: { children: string }) => (
  <h2 className="mt-10 text-xl font-semibold">{children}</h2>
);

export default function TermsPage() {
  return (
    <PublicShell>
      <article className="mx-auto w-full max-w-3xl px-4 py-10 sm:py-14 [&_p]:mt-3 [&_p]:leading-relaxed [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-5 [&_a]:text-green [&_a]:underline">
        <h1 className="text-4xl font-semibold tracking-tight">Terms</h1>
        <p className="text-lg text-ink-2">
          Tallyback is open source software run as a public testnet demonstration. By using it you
          agree to the points below.
        </p>

        <H2>Testnet only</H2>
        <p>
          Use only test tokens. They have no monetary value. Do not send real funds. Mainnet is
          switched off by configuration, and the contracts have not been audited.
        </p>

        <H2>No warranty</H2>
        <p>
          The service is provided as is. Testnets can reset, stall or change without notice, and
          test tokens can be lost. Settlement may be delayed or fail to complete on a network we do
          not control. We do not promise availability, speed or that any transaction will be
          processed.
        </p>

        <H2>You control your wallet</H2>
        <p>
          Every financial action is signed by your own wallet. We never hold your keys and cannot
          move, recover or reverse a transaction for you. Check the network, token and amount shown
          by your wallet before you sign.
        </p>

        <H2>Invoices are not tax documents</H2>
        <p>
          Invoices and receipts show the amounts the merchant entered and the records found on the
          blockchain. They are not tax invoices and carry no legal guarantee.
        </p>

        <H2>Acceptable use</H2>
        <ul>
          <li>Do not attempt to disrupt the service, its contracts or the networks it uses.</li>
          <li>Do not use it to collect payment for anything unlawful.</li>
          <li>
            Do not put personal or confidential information in invoice titles or notes shown to
            payers.
          </li>
        </ul>

        <H2>Source and support</H2>
        <p>
          The code is released under the MIT license at the{" "}
          <a href={SOURCE_URL} target="_blank" rel="noopener noreferrer">
            project repository<span className="sr-only"> (opens in a new tab)</span>
          </a>
          . Report bugs or security concerns there. Security reports follow the repository&apos;s
          SECURITY.md.
        </p>

        <p className="mt-10 text-sm text-ink-3">
          These terms describe a demonstration project. They are not legal advice and make no claim
          of regulatory compliance.
        </p>
      </article>
    </PublicShell>
  );
}
