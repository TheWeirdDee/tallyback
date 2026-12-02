import Link from "next/link";
import { PublicShell } from "../components/site";
import { LinkButton } from "../components/ui";

export const metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <PublicShell>
      <section className="mx-auto max-w-2xl px-4 py-24 text-center sm:px-6">
        <p className="text-sm font-medium text-ink-3">404</p>
        <h1 className="mt-2 text-3xl font-semibold">We could not find that page.</h1>
        <p className="mt-3 text-ink-2">
          The link may be wrong or the page may have moved. If you were sent an invoice link, ask
          the merchant for a new one.
        </p>
        <div className="mt-6 flex justify-center gap-3">
          <LinkButton href="/">Back to the home page</LinkButton>
          <Link
            href="/docs"
            className="inline-flex min-h-11 items-center rounded-lg border border-line-strong px-4 font-medium hover:bg-sunken"
          >
            Documentation
          </Link>
        </div>
      </section>
    </PublicShell>
  );
}
