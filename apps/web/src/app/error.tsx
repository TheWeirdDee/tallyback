"use client";

import { useEffect } from "react";
import { Button } from "../components/ui";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error.digest ?? error.message);
  }, [error]);
  return (
    <main id="main" className="mx-auto max-w-2xl px-4 py-24 text-center sm:px-6">
      <p className="text-sm font-medium text-ink-3">Error</p>
      <h1 className="mt-2 text-3xl font-semibold">Something went wrong.</h1>
      <p className="mt-3 text-ink-2">Try again or use the request ID when reporting the issue.</p>
      {error.digest ? (
        <p className="mt-2 text-sm">
          Request ID <span className="mono">{error.digest}</span>
        </p>
      ) : null}
      <div className="mt-6 flex justify-center gap-3">
        <Button onClick={reset}>Try again</Button>
        <a
          href="/"
          className="inline-flex min-h-11 items-center rounded-lg border border-line-strong px-4 font-medium hover:bg-sunken"
        >
          Back to the home page
        </a>
      </div>
    </main>
  );
}
