"use client";

import { Badge, Banner, Card, ErrorBlock, LoadingBlock } from "./ui";
import { useGet, type Health } from "../lib/queries";
import { relative, secondsLabel } from "../lib/format";

const tone = { healthy: "green", degraded: "amber", critical: "red", unknown: "neutral" } as const;
const label = {
  healthy: "Healthy",
  degraded: "Degraded",
  critical: "Critical",
  unknown: "Unknown",
} as const;

/** Public, read-only network status. Missing samples are shown as unknown, never as healthy. */
export function LiveHealth() {
  const q = useGet<Health>(["health-public"], "/public/health", { refetchMs: 20_000 });
  if (q.isError)
    return (
      <ErrorBlock
        message="Live status is delayed."
        requestId={q.error.requestId}
        onRetry={() => void q.refetch()}
      />
    );
  if (!q.data) return <LoadingBlock label="Loading network status" />;
  const h = q.data.data;
  return (
    <div className="space-y-4">
      <Banner tone={tone[h.overall]} live="off" title={`Overall: ${label[h.overall]}`}>
        Updated {relative(h.asOf)}. Indexer lag:{" "}
        {h.indexer.lagSeconds === null ? "Unknown" : secondsLabel(h.indexer.lagSeconds)}. Open
        incidents: {h.openIncidents}.
      </Banner>
      <ul className="grid gap-4 md:grid-cols-3">
        {h.chains.map((c) => (
          <li key={c.chainId}>
            <Card as="article" className="h-full">
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-semibold">{c.name}</h3>
                <Badge tone={tone[c.status]}>{label[c.status]}</Badge>
              </div>
              <p className="mt-2 text-sm text-ink-2">
                {c.sampledAt ? `Sampled ${relative(c.sampledAt)}` : "No sample recorded"}
              </p>
              {c.reasons.length ? (
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-2">
                  {c.reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : null}
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
