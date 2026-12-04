import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { api, login, startStack, type Session, type Stack } from "./harness";

let stack: Stack;
let session: Session;
let call: ReturnType<typeof api>;
beforeAll(async () => {
  stack = await startStack();
  call = api(stack);
  session = await login(stack, stack.dn.accounts.merchant);
});
afterAll(async () => stack?.stop());

it("serves 100 concurrent public reads and 10 concurrent idempotent draft writes", async () => {
  const measure = async (
    count: number,
    action: (index: number) => Promise<{ status: number; json: unknown }>,
  ) => {
    const results = await Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const started = performance.now();
        const response = await action(index);
        return { response, ms: performance.now() - started };
      }),
    );
    const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
    return {
      results,
      count,
      p50Ms: sorted[Math.ceil(count * 0.5) - 1],
      p95Ms: sorted[Math.ceil(count * 0.95) - 1],
    };
  };
  stack.limiter.reset();
  const reads = await measure(100, () => call("GET", "/public/health"));
  expect(reads.results.every((r) => r.response.status === 200)).toBe(true);
  const body = {
    reference: "CONCURRENT-LOAD",
    title: "Concurrency acceptance test",
    amountRaw: "1000000",
    expiresAt: new Date(Date.now() + 7_200_000).toISOString(),
    acceptedChains: [84532],
    recipients: { 84532: stack.dn.accounts.merchant.address },
  };
  const writes = await measure(10, () =>
    call("POST", `/workspaces/${session.workspaceId}/invoices`, {
      session,
      body,
      headers: { "idempotency-key": "load-same-request-10" },
    }),
  );
  expect(writes.results.every((r) => r.response.status === 201)).toBe(true);
  const ids = writes.results.map((r) => (r.response.json as { data: { id: string } }).data.id);
  expect(new Set(ids).size).toBe(1);
  const output = fileURLToPath(new URL("../../../.private/load", import.meta.url));
  mkdirSync(output, { recursive: true });
  const summary = {
    measuredAt: new Date().toISOString(),
    environment: "isolated-local-stack",
    node: process.version,
    method:
      "Concurrent Fastify injection against real PostgreSQL; excludes network/TLS/browser latency. Public health is an uncached database read. Draft writes use one shared idempotency key.",
    publicReads: { n: reads.count, p50Ms: reads.p50Ms, p95Ms: reads.p95Ms },
    draftWrites: { n: writes.count, p50Ms: writes.p50Ms, p95Ms: writes.p95Ms },
  };
  writeFileSync(
    resolve(output, `acceptance-${Date.now()}.json`),
    JSON.stringify(summary, null, 2) + "\n",
  );
  console.log(JSON.stringify(summary));
});
