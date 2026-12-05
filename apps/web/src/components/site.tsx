"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { LinkButton, Logo, TestnetChip } from "./ui";

const nav = [
  { href: "/#how-it-works", label: "How it works" },
  { href: "/guide", label: "How to use" },
  { href: "/proof", label: "On-chain proof" },
  { href: "/#faq", label: "FAQ" },
  { href: "/docs", label: "Docs" },
];

import { SOURCE_URL } from "../lib/links";

export { SOURCE_URL };

export function SiteHeader() {
  const [open, setOpen] = useState(false);
  return (
    <header className="no-print sticky top-0 z-30 border-b border-line bg-paper/95 backdrop-blur">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-surface focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <Link href="/" aria-label="Tallyback home" className="rounded-md">
          <Logo />
        </Link>
        <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
          {nav.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className="rounded-md px-3 py-2 text-[15px] font-medium text-ink-2 hover:bg-sunken hover:text-ink"
            >
              {n.label}
            </Link>
          ))}
          <a
            href={SOURCE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-md px-3 py-2 text-[15px] font-medium text-ink-2 hover:bg-sunken hover:text-ink"
          >
            GitHub<span className="sr-only"> (opens in a new tab)</span>
          </a>
          <LinkButton href="/connect" className="ml-2">
            Open app
          </LinkButton>
        </nav>
        <button
          type="button"
          className="inline-flex min-h-11 items-center rounded-lg border border-line-strong bg-surface px-3 text-[15px] font-medium md:hidden"
          aria-expanded={open}
          aria-controls="mobile-nav"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Close menu" : "Menu"}
        </button>
      </div>
      {open && (
        <nav
          id="mobile-nav"
          aria-label="Primary"
          className="border-t border-line bg-paper px-4 pb-4 md:hidden"
        >
          <ul className="flex flex-col py-2">
            {[...nav, { href: "/connect", label: "Open app" }].map((n) => (
              <li key={n.href}>
                <Link
                  href={n.href}
                  onClick={() => setOpen(false)}
                  className="block rounded-md px-3 py-3 text-[16px] font-medium hover:bg-sunken"
                >
                  {n.label}
                </Link>
              </li>
            ))}
            <li>
              <a
                href={SOURCE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="block rounded-md px-3 py-3 text-[16px] font-medium hover:bg-sunken"
              >
                GitHub<span className="sr-only"> (opens in a new tab)</span>
              </a>
            </li>
          </ul>
        </nav>
      )}
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="no-print mt-20 border-t border-line bg-sunken">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 sm:px-6 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
        <div>
          <Logo />
          <p className="mt-3 max-w-xs text-sm text-ink-2">
            One USDC invoice, payable on Base or Unichain. The merchant is paid once and duplicate
            deposits go back automatically.
          </p>
          <div className="mt-3">
            <TestnetChip />
          </div>
        </div>
        <FooterCol
          title="Product"
          links={[
            ["/connect", "Open app"],
            ["/#how-it-works", "How it works"],
            ["/proof", "On-chain proof"],
            ["/#faq", "FAQ"],
          ]}
        />
        <FooterCol
          title="Developers"
          links={[
            ["/docs", "Documentation"],
            ["/docs#api", "API quickstart"],
            ["/openapi.json", "OpenAPI document"],
            ["/docs#contracts", "Contract addresses"],
          ]}
        />
        <div>
          <h2 className="text-sm font-semibold text-ink">Project</h2>
          <ul className="mt-3 space-y-2 text-sm text-ink-2">
            <li>
              <a
                className="hover:text-ink hover:underline"
                href={SOURCE_URL}
                target="_blank"
                rel="noopener noreferrer"
              >
                Source on GitHub<span className="sr-only"> (opens in a new tab)</span>
              </a>
            </li>
            <li>
              <a
                className="hover:text-ink hover:underline"
                href={`${SOURCE_URL}/blob/main/SECURITY.md`}
                target="_blank"
                rel="noopener noreferrer"
              >
                Security<span className="sr-only"> (opens in a new tab)</span>
              </a>
            </li>
            <li>
              <Link className="hover:text-ink hover:underline" href="/proof#health">
                Network status
              </Link>
            </li>
            <li>
              <Link className="hover:text-ink hover:underline" href="/privacy">
                Privacy
              </Link>
            </li>
            <li>
              <Link className="hover:text-ink hover:underline" href="/terms">
                Terms
              </Link>
            </li>
          </ul>
        </div>
      </div>
      <div className="border-t border-line px-4 py-4 text-center text-sm text-ink-3">
        Testnet software on Base Sepolia, Unichain Sepolia and Reactive Lasna. No third-party audit;
        not for real funds. Open source under the MIT license.
      </div>
    </footer>
  );
}

function FooterCol({ title, links }: { title: string; links: [string, string][] }) {
  return (
    <div>
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <ul className="mt-3 space-y-2 text-sm text-ink-2">
        {links.map(([href, label]) => (
          <li key={href}>
            {href.endsWith(".json") ? (
              <a className="hover:text-ink hover:underline" href={href}>
                {label}
              </a>
            ) : (
              <Link className="hover:text-ink hover:underline" href={href}>
                {label}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PublicShell({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      <main id="main" tabIndex={-1} className="outline-none">
        {children}
      </main>
      <SiteFooter />
    </>
  );
}
