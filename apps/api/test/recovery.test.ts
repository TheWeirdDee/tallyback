import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approveAndDeposit, buildTerms, getInvoice, registerInvoice } from "@tallyback/devnet";
import { BASE_SEPOLIA_ID } from "@tallyback/shared";
import type { Hex } from "viem";
import { api, login, startStack, USDC, type Session, type Stack } from "./harness";
import { reconstructInvoice } from "../../../scripts/lib/recovery";

let stack: Stack;
let owner: Session;
let other: Session;
let invoiceId: Hex;
let call: ReturnType<typeof api>;
beforeAll(async () => {
  stack = await startStack();
  call = api(stack);
  owner = await login(stack, stack.dn.accounts.merchant);
  other = await login(stack, stack.dn.accounts.merchant2);
  const registered = await registerInvoice(
    stack.dn,
    buildTerms(stack.dn, { amountRaw: 2n * USDC }),
  );
  invoiceId = registered.invoiceId;
  await stack.sync();
  const chain = await getInvoice(stack.dn, invoiceId);
  await approveAndDeposit(
    stack.dn,
    BASE_SEPOLIA_ID,
    stack.dn.accounts.payerA,
    invoiceId,
    chain.termsHash,
    2n * USDC,
  );
  await stack.sync();
});
afterAll(async () => stack?.stop());

describe("chain-only invoice recovery", () => {
  it("reconstructs exact settlement without the API or database", async () => {
    const recovered = await reconstructInvoice(
      stack.dn.manifest,
      {
        5318007: stack.dn.lasna.pub,
        84532: stack.dn.base.pub,
        1301: stack.dn.unichain.pub,
      },
      invoiceId,
    );
    expect(recovered.projection.registered).toBe(true);
    expect(recovered.projection.deposits.reduce((sum, d) => sum + d.releasedConfirmedRaw, 0n)).toBe(
      2n * USDC,
    );
    expect(recovered.events.length).toBeGreaterThan(5);
  });
  it("rejects anonymous, malformed and non-owner imports", async () => {
    expect(
      (
        await call("POST", `/workspaces/${owner.workspaceId}/invoices/import`, {
          body: { invoiceId },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call("POST", `/workspaces/${owner.workspaceId}/invoices/import`, {
          session: owner,
          body: { invoiceId: "bad" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("POST", `/workspaces/${other.workspaceId}/invoices/import`, {
          session: other,
          body: { invoiceId },
        })
      ).status,
    ).toBe(404);
  });
  it("rejects a valid but nonexistent invoice id", async () => {
    expect(
      (
        await call("POST", `/workspaces/${owner.workspaceId}/invoices/import`, {
          session: owner,
          body: { invoiceId: `0x${"ab".repeat(32)}` },
        })
      ).status,
    ).toBe(404);
  });
  it("imports concurrent requests once and reconstructs paid accounting from canonical events", async () => {
    const results = await Promise.all(
      [1, 2].map(() =>
        call("POST", `/workspaces/${owner.workspaceId}/invoices/import`, {
          session: owner,
          body: { invoiceId, reference: "RECOVERED-1" },
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    const first = results[0]!.json!.data as { id: string; publicId: string };
    expect((results[1]!.json!.data as { id: string }).id).toBe(first.id);
    await stack.sync();
    const detail = await call("GET", `/workspaces/${owner.workspaceId}/invoices/${first.id}`, {
      session: owner,
    });
    expect(detail.status).toBe(200);
    const view = detail.json!.data as {
      status: string;
      amountRaw: string;
      totals: { confirmedPrincipalRaw: string };
      reference: string;
    };
    expect(view.amountRaw).toBe("2000000");
    expect(view.status).toBe("PAID");
    expect(view.totals.confirmedPrincipalRaw).toBe("2000000");
    expect(view.reference).toBe("RECOVERED-1");
    const publicView = await call("GET", `/public/invoices/${first.publicId}`);
    expect(publicView.status).toBe(200);
    expect((publicView.json!.data as { payable: boolean }).payable).toBe(false);
  });
  it("cannot mutate recovered financial terms", async () => {
    const recovered = await call("POST", `/workspaces/${owner.workspaceId}/invoices/import`, {
      session: owner,
      body: { invoiceId },
    });
    const id = (recovered.json!.data as { id: string }).id;
    const result = await call("PATCH", `/workspaces/${owner.workspaceId}/invoices/${id}`, {
      session: owner,
      body: { amountRaw: "9000000" },
    });
    expect(result.status).toBe(409);
  });
});
