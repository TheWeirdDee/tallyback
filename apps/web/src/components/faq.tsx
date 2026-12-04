"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

if (typeof window !== "undefined") gsap.registerPlugin(ScrollTrigger);

/**
 * FAQ with a pinned left column: on wide screens the heading and a progress rail stay in view while the
 * questions scroll past, and each question slides in as it arrives. With reduced motion, or on narrow
 * screens, nothing is pinned or animated and the list reads as a plain document.
 */
export type FaqItem = { q: string; a: ReactNode };

export function Faq({ items }: { items: FaqItem[] }) {
  const root = useRef<HTMLElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(1);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const ctx = gsap.context(() => {
      const mm = gsap.matchMedia();
      mm.add("(min-width: 1024px) and (prefers-reduced-motion: no-preference)", () => {
        const list = el.querySelector<HTMLElement>("[data-faq-list]")!;
        ScrollTrigger.create({
          trigger: list,
          start: "top 96px",
          end: () => `bottom ${96 + (left.current?.offsetHeight ?? 0)}px`,
          pin: left.current,
          pinSpacing: false,
          onUpdate: (self) => {
            if (bar.current) bar.current.style.transform = `scaleY(${self.progress})`;
            setSeen(Math.min(items.length, Math.max(1, Math.ceil(self.progress * items.length))));
          },
        });
        const rows = gsap.utils.toArray<HTMLElement>("[data-faq-item]", el);
        gsap.set(rows, { autoAlpha: 0, y: 28 });
        ScrollTrigger.batch(rows, {
          start: "top 88%",
          once: true,
          onEnter: (batch) =>
            gsap.to(batch, {
              autoAlpha: 1,
              y: 0,
              duration: 0.6,
              ease: "power3.out",
              stagger: 0.08,
            }),
        });
        return () => gsap.set(rows, { clearProps: "all" });
      });
    }, el);
    return () => ctx.revert();
  }, [items.length]);

  return (
    <section
      ref={root}
      id="faq"
      aria-labelledby="faq-title"
      className="scroll-mt-20 border-b border-line"
    >
      <div className="mx-auto grid max-w-6xl gap-10 px-4 py-20 sm:px-6 lg:grid-cols-[1fr_1.6fr]">
        <div>
          <div ref={left}>
            <p className="mono text-xs uppercase tracking-[0.14em] text-ink-3">05 / Questions</p>
            <h2
              id="faq-title"
              className="mt-4 text-4xl font-semibold tracking-[-0.02em] sm:text-5xl"
            >
              Before you pay
              <br />
              or get paid.
            </h2>
            <p className="mt-5 max-w-sm text-ink-2">
              Networks, timing, refunds, failures and what you can check yourself. Still unsure?
              Every claim here links to something you can verify.
            </p>
            <div aria-hidden="true" className="mt-8 hidden items-center gap-4 lg:flex">
              <span className="relative h-24 w-px overflow-hidden bg-line-strong">
                <span
                  ref={bar}
                  className="absolute inset-0 origin-top bg-green"
                  style={{ transform: "scaleY(0)" }}
                />
              </span>
              <span className="mono text-sm text-ink-3">
                <span className="text-ink">{String(seen).padStart(2, "0")}</span> /{" "}
                {String(items.length).padStart(2, "0")}
              </span>
            </div>
          </div>
        </div>
        <div data-faq-list className="divide-y divide-line border-y border-line">
          {items.map(({ q, a }, i) => (
            <details key={q} data-faq-item className="group py-1">
              <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-3 font-medium [&::-webkit-details-marker]:hidden">
                <span className="flex gap-4">
                  <span className="mono pt-0.5 text-xs text-ink-3">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  {q}
                </span>
                <span
                  aria-hidden="true"
                  className="text-xl leading-none text-ink-3 transition-transform group-open:rotate-45"
                >
                  +
                </span>
              </summary>
              <div className="pb-5 pl-9 text-ink-2">{a}</div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
