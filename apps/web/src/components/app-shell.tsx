"use client";

import { useDisconnect } from "wagmi";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Banner, Button, LinkButton, Logo, LoadingBlock, TestnetChip } from "./ui";
import { WalletPill } from "./wallet";
import { useSession } from "../lib/session";
import { useGet, type Health } from "../lib/queries";

const NAV: { href: string; label: string }[] = [
  { href: "/app", label: "Overview" },
  { href: "/app/invoices", label: "Invoices" },
  { href: "/app/payments", label: "Payments" },
  { href: "/app/refunds", label: "Refunds" },
  { href: "/app/analytics", label: "Analytics" },
  { href: "/app/health", label: "Health" },
  { href: "/app/settings", label: "Settings" },
  { href: "/app/settings/developers", label: "Developers" },
];

export function PageTitle({ title }: { title: string }) {
  useEffect(() => {
    document.title = `${title} | Tallyback`;
  }, [title]);
  return null;
}

function isActive(path: string, href: string): boolean {
  if (href === "/app") return path === "/app";
  if (href === "/app/settings") return path === "/app/settings";
  return path === href || path.startsWith(`${href}/`);
}

function HealthBanner() {
  const q = useGet<Health>(["health"], "/public/health", { refetchMs: 15_000 });
  if (q.isError) {
    return (
      <Banner tone="amber" title="Live status is delayed.">
        We could not check network health just now. View the contracts for the latest state.
      </Banner>
    );
  }
  const h = q.data?.data;
  if (!h || h.overall === "healthy") return null;
  // A funding reason wins over "unknown": an unconfirmed subscription check must not hide a real,
  // actionable shortfall behind a vague banner.
  const funding = h.chains.some((c) =>
    c.reasons.some((r) => /funds cover|debt is outstanding|keeper wallet holds less/i.test(r)),
  );
  if (funding) {
    return (
      <Banner
        tone={h.overall === "critical" ? "red" : "amber"}
        title="The automation has insufficient network funds."
      >
        A wallet that pays for Reactive gas (the coordinator reserve or the keeper) is low on
        lREACT. Registered invoices stay safe; expiries and retries wait until it is topped up.{" "}
        <Link className="font-medium underline" href="/app/health">
          View health
        </Link>
      </Banner>
    );
  }
  if (h.overall === "unknown") {
    return (
      <Banner tone="amber" title="We cannot verify network health right now.">
        Do not rely on this page for live status.{" "}
        <Link className="font-medium underline" href="/app/health">
          View details
        </Link>
      </Banner>
    );
  }
  return (
    <Banner
      tone={h.overall === "critical" ? "red" : "amber"}
      title={`Network status: ${h.overall}.`}
    >
      <Link className="font-medium underline" href="/app/health">
        View health
      </Link>
    </Banner>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { me, loading, workspace, setWorkspaceId, signOut } = useSession();
  const path = usePathname();
  const { disconnect } = useDisconnect();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);

  if (loading) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-16">
        <LoadingBlock label="Loading your workspace" />
      </div>
    );
  }
  if (!me || !workspace) {
    return (
      <main id="main" className="mx-auto max-w-xl px-4 py-24 text-center">
        <h1 className="text-2xl font-semibold">Sign in to continue</h1>
        <p className="mt-2 text-ink-2">Your session has ended or you have not signed in yet.</p>
        <div className="mt-6 flex justify-center">
          <LinkButton href="/connect">Connect wallet</LinkButton>
        </div>
      </main>
    );
  }

  const nav = (
    <nav aria-label="Workspace" className="flex flex-col gap-0.5">
      {NAV.map((n) => (
        <Link
          key={n.href}
          href={n.href}
          aria-current={isActive(path, n.href) ? "page" : undefined}
          className="rounded-md px-3 py-2.5 text-[15px] font-medium text-ink-2 hover:bg-raised hover:text-ink aria-[current=page]:bg-raised aria-[current=page]:text-ink"
        >
          {n.label}
        </Link>
      ))}
    </nav>
  );

  return (
    <div className="app-workspace min-h-dvh bg-paper lg:flex lg:h-dvh lg:flex-col lg:overflow-hidden">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <header className="no-print sticky top-0 z-30 shrink-0 border-b border-line bg-paper/95 backdrop-blur">
        <div className="flex items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          <div className="flex items-center gap-3">
            <button
              type="button"
              className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-3 text-[15px] font-medium lg:hidden"
              aria-expanded={open}
              aria-controls="app-nav"
              onClick={() => setOpen((v) => !v)}
            >
              {open ? "Close menu" : "Menu"}
            </button>
            <Link href="/" aria-label="Tallyback home">
              <Logo />
            </Link>
            <div className="hidden lg:block">
              <label htmlFor="ws" className="sr-only">
                Workspace
              </label>
              <select
                id="ws"
                value={workspace.id}
                onChange={(e) => setWorkspaceId(e.target.value)}
                className="min-h-10 rounded-lg border border-line-strong bg-surface px-2 text-[15px]"
              >
                {me.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden md:inline">
              <TestnetChip />
            </span>
            <WalletPill compact />
            <span className="hidden lg:inline-flex">
              <Button
                variant="ghost"
                className="min-h-9 px-2 py-1 text-[14px]"
                onClick={() => void signOut()}
              >
                Sign out
              </Button>
            </span>
          </div>
        </div>
        {open && (
          <div
            id="app-nav"
            className="max-h-[calc(100dvh-5rem)] overflow-y-auto border-t border-line bg-paper px-4 py-3 lg:hidden"
          >
            <div className="mb-3 lg:hidden">
              <label htmlFor="ws-m" className="mb-1 block text-sm font-medium">
                Workspace
              </label>
              <select
                id="ws-m"
                value={workspace.id}
                onChange={(e) => setWorkspaceId(e.target.value)}
                className="min-h-11 w-full rounded-lg border border-line-strong bg-surface px-2"
              >
                {me.workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </div>
            {nav}
            <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-3 lg:hidden">
              <Button variant="secondary" onClick={() => disconnect()}>
                Disconnect wallet
              </Button>
              <Button variant="secondary" onClick={() => void signOut()}>
                Sign out
              </Button>
            </div>
          </div>
        )}
      </header>
      <div className="lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[14rem_minmax(0,1fr)] lg:overflow-hidden">
        <aside className="no-print hidden overflow-y-auto border-r border-line px-3 py-6 lg:block">
          {nav}
        </aside>
        <main
          id="main"
          tabIndex={-1}
          className="min-w-0 scroll-pt-6 px-4 py-6 outline-none sm:px-6 lg:overflow-y-auto lg:px-8 lg:py-8"
        >
          <div className="mx-auto max-w-5xl space-y-5">
            {path !== "/app/health" && <HealthBanner />}
            {children}
          </div>
        </main>
      </div>
    </div>
  );
}
