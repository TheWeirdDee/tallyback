"use client";

import Link from "next/link";
import {
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { chainLabel, explorerAddressUrl, explorerTxUrl } from "@tallyback/shared";
import { shortHex } from "../lib/format";

export function cx(...a: (string | false | null | undefined)[]): string {
  return a.filter(Boolean).join(" ");
}

/* ----------------------------------------------------------------------------- buttons */

type Variant = "primary" | "secondary" | "ghost" | "danger";
const variants: Record<Variant, string> = {
  primary: "bg-ink text-paper hover:bg-ink-2 disabled:bg-ink-3/40 disabled:text-paper/80",
  secondary:
    "bg-surface text-ink border border-line-strong hover:bg-sunken disabled:text-ink-3 disabled:bg-sunken",
  ghost: "bg-transparent text-ink hover:bg-sunken disabled:text-ink-3",
  danger: "bg-red text-paper hover:brightness-110 disabled:opacity-50",
};
const base =
  "inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[15px] font-medium leading-none transition-colors disabled:cursor-not-allowed min-h-11";

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; loading?: boolean }
>(function Button({ variant = "primary", loading, disabled, className, children, ...rest }, ref) {
  return (
    <button
      ref={ref}
      {...rest}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cx(base, variants[variant], className)}
    >
      {loading && <Spinner />}
      {children}
    </button>
  );
});

export function LinkButton({
  href,
  variant = "primary",
  className,
  children,
  external,
}: {
  href: string;
  variant?: Variant;
  className?: string;
  children: ReactNode;
  external?: boolean;
}) {
  const cls = cx(base, variants[variant], className);
  if (external) {
    return (
      <a href={href} className={cls} target="_blank" rel="noopener noreferrer">
        {children}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  return (
    <Link href={href} className={cls}>
      {children}
    </Link>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span role={label ? "status" : undefined} className="inline-flex items-center">
      <svg className="tb-spin h-4 w-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" opacity="0.25" />
        <path
          d="M21 12a9 9 0 0 0-9-9"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
        />
      </svg>
      {label ? <span className="sr-only">{label}</span> : null}
    </span>
  );
}

/* -------------------------------------------------------------------------------- cards */

export function Card({
  children,
  className,
  as: Tag = "section",
}: {
  children: ReactNode;
  className?: string;
  as?: "section" | "div" | "article";
}) {
  return (
    <Tag
      className={cx(
        "print-card rounded-[10px] border border-line bg-surface p-5 sm:p-6",
        className,
      )}
    >
      {children}
    </Tag>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold sm:text-[28px]">{title}</h1>
        {description ? <p className="mt-1.5 max-w-2xl text-ink-2">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------- badges */

type Tone = "green" | "amber" | "red" | "blue" | "neutral";
const tones: Record<Tone, string> = {
  green: "bg-surface text-green-strong border-line",
  amber: "bg-amber-soft text-amber border-amber/30",
  red: "bg-red-soft text-red border-red/30",
  blue: "bg-blue-soft text-blue border-blue/25",
  neutral: "bg-sunken text-ink-2 border-line",
};

/** Status is always conveyed with text, never colour alone. */
export function Badge({
  tone = "neutral",
  children,
  icon,
}: {
  tone?: Tone;
  children: ReactNode;
  icon?: string;
}) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[13px] font-medium whitespace-nowrap",
        tones[tone],
      )}
    >
      {icon ? <span aria-hidden="true">{icon}</span> : null}
      {children}
    </span>
  );
}

const STATUS: Record<string, { tone: Tone; label: string; icon: string }> = {
  DRAFT: { tone: "neutral", label: "Draft", icon: "○" },
  ACTIVATING: { tone: "amber", label: "Activating", icon: "◔" },
  OPEN: { tone: "blue", label: "Open", icon: "●" },
  SETTLING: { tone: "amber", label: "Settling", icon: "◔" },
  PAID: { tone: "green", label: "Paid", icon: "✓" },
  EXPIRED: { tone: "neutral", label: "Expired", icon: "◌" },
  CANCELLED: { tone: "neutral", label: "Cancelled", icon: "✕" },
  UNKNOWN: { tone: "amber", label: "Unknown", icon: "?" },
  ESCROWED: { tone: "amber", label: "In escrow", icon: "◔" },
  ACCEPTED_SETTLING: { tone: "amber", label: "Accepted, settling", icon: "◔" },
  SETTLED: { tone: "green", label: "Settled", icon: "✓" },
  SETTLED_EXCESS_PENDING: { tone: "amber", label: "Settled, excess pending", icon: "◔" },
  REFUND_AUTHORIZED: { tone: "amber", label: "Refund authorized", icon: "◔" },
  REFUNDED: { tone: "green", label: "Returned", icon: "✓" },
  DELIVERY_FAILED: { tone: "red", label: "Delivery needs attention", icon: "!" },
  PENDING: { tone: "amber", label: "Pending", icon: "◔" },
  RETURNED: { tone: "green", label: "Returned", icon: "✓" },
  FAILED: { tone: "red", label: "Needs attention", icon: "!" },
  healthy: { tone: "green", label: "Healthy", icon: "✓" },
  degraded: { tone: "amber", label: "Degraded", icon: "!" },
  critical: { tone: "red", label: "Critical", icon: "!" },
  unknown: { tone: "neutral", label: "Unknown", icon: "?" },
  passed: { tone: "green", label: "Passed", icon: "✓" },
  failed: { tone: "red", label: "Failed", icon: "!" },
  incomplete: { tone: "amber", label: "Incomplete", icon: "◔" },
};

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { tone: "neutral" as Tone, label: status, icon: "" };
  return (
    <Badge tone={s.tone} icon={s.icon}>
      {s.label}
    </Badge>
  );
}

export function TestnetChip() {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-amber/40 bg-amber-soft px-2.5 py-0.5 text-[13px] font-medium text-amber">
      <span aria-hidden="true">●</span>Testnet · No real funds
    </span>
  );
}

export function ChainBadge({ chainId }: { chainId: number }) {
  return <Badge tone="neutral">{chainLabel(chainId)}</Badge>;
}

/* ------------------------------------------------------------------------------ banners */

export function Banner({
  tone = "neutral",
  title,
  children,
  live = "polite",
  action,
}: {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
  live?: "polite" | "assertive" | "off";
  action?: ReactNode;
}) {
  return (
    <div
      role={live === "assertive" ? "alert" : live === "polite" ? "status" : undefined}
      className={cx(
        "rounded-lg border px-4 py-3 text-[15px]",
        tone === "green" ? "border-line bg-surface text-ink-2 [&_p]:text-ink" : tones[tone],
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          {title ? <p className="font-semibold">{title}</p> : null}
          {children ? <div className={cx(title && "mt-0.5")}>{children}</div> : null}
        </div>
        {action}
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  body,
  action,
}: {
  title: string;
  body?: string;
  action?: ReactNode;
}) {
  return (
    <div className="rounded-[10px] border border-dashed border-line-strong bg-surface px-6 py-12 text-center">
      <p className="text-lg font-semibold">{title}</p>
      {body ? <p className="mx-auto mt-1.5 max-w-md text-ink-2">{body}</p> : null}
      {action ? <div className="mt-5 flex justify-center">{action}</div> : null}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cx("animate-pulse rounded-md bg-sunken", className)} />;
}

export function LoadingBlock({ label = "Loading" }: { label?: string }) {
  return (
    <div role="status" className="space-y-3">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-6 w-1/3" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

export function ErrorBlock({
  message,
  requestId,
  onRetry,
}: {
  message: string;
  requestId?: string;
  onRetry?: () => void;
}) {
  return (
    <Banner
      tone="red"
      live="assertive"
      title={message}
      action={
        onRetry ? (
          <Button variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        ) : undefined
      }
    >
      {requestId ? (
        <p className="mt-1 text-sm">
          Request ID <span className="mono">{requestId}</span>
        </p>
      ) : null}
    </Banner>
  );
}

/* -------------------------------------------------------------------------------- forms */

export function Field({
  label,
  hint,
  error,
  children,
  id,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: (p: { id: string; "aria-describedby"?: string; "aria-invalid"?: boolean }) => ReactNode;
  id?: string;
}) {
  const auto = useId();
  const fid = id ?? auto;
  const desc =
    [hint ? `${fid}-hint` : null, error ? `${fid}-err` : null].filter(Boolean).join(" ") ||
    undefined;
  return (
    <div>
      <label htmlFor={fid} className="mb-1.5 block text-[15px] font-medium">
        {label}
      </label>
      {children({ id: fid, "aria-describedby": desc, "aria-invalid": error ? true : undefined })}
      {hint ? (
        <p id={`${fid}-hint`} className="mt-1 text-sm text-ink-3">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={`${fid}-err`} role="alert" className="mt-1 text-sm font-medium text-red">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const control =
  "w-full rounded-lg border border-line-strong bg-surface px-3 py-2.5 text-[15px] text-ink placeholder:text-ink-3 min-h-11 aria-[invalid=true]:border-red";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, ...p }, ref) {
    return <input ref={ref} {...p} className={cx(control, className)} />;
  },
);
export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(
  function Select({ className, ...p }, ref) {
    return <select ref={ref} {...p} className={cx(control, className)} />;
  },
);
export const Textarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement>
>(function Textarea({ className, ...p }, ref) {
  return <textarea ref={ref} {...p} className={cx(control, "min-h-24", className)} />;
});

/* -------------------------------------------------------------------------- copy & hashes */

export function CopyButton({
  value,
  label = "Copy",
  copiedMessage = "Copied",
}: {
  value: string;
  label?: string;
  copiedMessage?: string;
}) {
  const [done, setDone] = useState(false);
  const t = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (t.current && clearTimeout(t.current)), []);
  return (
    <>
      <button
        type="button"
        className="inline-flex min-h-8 items-center rounded-md border border-line-strong bg-surface px-2 text-[13px] font-medium text-ink-2 hover:bg-sunken"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setDone(true);
            if (t.current) clearTimeout(t.current);
            t.current = setTimeout(() => setDone(false), 1800);
          } catch {
            setDone(false);
          }
        }}
      >
        {done ? "Copied" : label}
        <span className="sr-only"> {label.toLowerCase() === "copy" ? "full value" : ""}</span>
      </button>
      <span role="status" className="sr-only">
        {done ? copiedMessage : ""}
      </span>
    </>
  );
}

/** Truncated hash or address with the full value copyable and available to assistive technology. */
export function HashText({
  value,
  chainId,
  kind = "tx",
  full,
}: {
  value: string;
  chainId?: number;
  kind?: "tx" | "address" | "plain";
  full?: boolean;
}) {
  const href =
    chainId && kind !== "plain"
      ? kind === "tx"
        ? explorerTxUrl(chainId, value)
        : explorerAddressUrl(chainId, value)
      : null;
  const text = full ? value : shortHex(value, 8, 6);
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-2 align-middle">
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="mono break-hash text-ink-2 underline decoration-line-strong underline-offset-4 hover:text-ink hover:decoration-ink-2"
          title={value}
        >
          {text}
          <span className="sr-only"> {value}. Opens the block explorer in a new tab.</span>
        </a>
      ) : (
        <span className="mono break-hash" title={value}>
          {text}
          <span className="sr-only"> {value}</span>
        </span>
      )}
      <CopyButton value={value} label="Copy" copiedMessage="Value copied" />
    </span>
  );
}

export function Amount({ value, strong }: { value: string; strong?: boolean }) {
  return <span className={cx("num whitespace-nowrap", strong && "font-semibold")}>{value}</span>;
}

/* --------------------------------------------------------------------------------- table */

export function Table({
  caption,
  head,
  children,
}: {
  caption: string;
  head: string[];
  children: ReactNode;
}) {
  return (
    <div
      className="overflow-x-auto rounded-[10px] border border-line bg-surface"
      tabIndex={0}
      role="region"
      aria-label={`${caption}, scrollable`}
    >
      <table className="w-full min-w-[640px] border-collapse text-left text-[15px]">
        <caption className="sr-only">{caption}</caption>
        <thead className="bg-sunken text-sm text-ink-2">
          <tr>
            {head.map((h) => (
              <th key={h} scope="col" className="px-4 py-2.5 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  );
}
export const Td = ({ children, className }: { children: ReactNode; className?: string }) => (
  <td className={cx("px-4 py-3 align-top", className)}>{children}</td>
);

/* -------------------------------------------------------------------------------- dialog */

/** Native <dialog>: focus is trapped while open and returns to the opener on close. */
export function Dialog({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose(): void;
  title: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-[12px] border border-line bg-surface p-0 shadow-xl"
    >
      <div className="p-6">
        <h2 id={titleId} className="text-xl font-semibold">
          {title}
        </h2>
        <div className="mt-3">{children}</div>
      </div>
    </dialog>
  );
}

/* ----------------------------------------------------------------------------- live region */

/** Polite announcement for status changes. Does not move focus. */
export function LiveRegion({ message }: { message: string }) {
  return (
    <div role="status" aria-live="polite" className="sr-only">
      {message}
    </div>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-2 font-semibold tracking-tight", className)}>
      <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
        <rect width="24" height="24" rx="6" className="fill-green" />
        <path
          d="M6.5 8.5h11M6.5 12h11M6.5 15.5h6.5"
          className="stroke-paper"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
      Tallyback
    </span>
  );
}
