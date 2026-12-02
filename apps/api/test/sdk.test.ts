import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  TallybackApiError,
  createTallyback,
  newIdempotencyKey,
  signWebhook,
  verifyWebhook,
} from "@tallyback/sdk";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";
import { api, login, startStack, type Stack } from "./harness";

let s: Stack;
let baseUrl: string;
let workspaceId: string;
let apiKey: string;

beforeAll(async () => {
  s = await startStack();
  const call = api(s);
  const sess = await login(s, s.dn.accounts.merchant);
  workspaceId = sess.workspaceId;
  const created = await call("POST", `/workspaces/${workspaceId}/keys`, {
    session: sess,
    body: { name: "sdk", scopes: ["invoices:read", "invoices:write", "payments:read"] },
  });
  apiKey = (created.json!.data as { secret: string }).secret;
  baseUrl = await s.built.app.listen({ port: 0, host: "127.0.0.1" });
}, 120_000);
afterAll(async () => s?.stop());

const input = () => ({
  reference: "SDK-1",
  title: "SDK invoice",
  amountRaw: "5000000",
  expiresAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
  acceptedChains: [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID],
  recipients: {
    [BASE_SEPOLIA_ID]: "0x00000000000000000000000000000000000c0c01",
    [UNICHAIN_SEPOLIA_ID]: "0x00000000000000000000000000000000000c0c02",
  },
});

describe("typed SDK against the live API", () => {
  it("creates a draft idempotently and reads it back", async () => {
    const tb = createTallyback({ baseUrl, apiKey });
    const key = newIdempotencyKey();
    const body = input();
    const a = await tb.createDraft(workspaceId, body, key);
    const b = await tb.createDraft(workspaceId, body, key);
    expect(a.data.id).toBe(b.data.id);
    expect(a.data.registrationTransaction.chainId).toBe(5318007);
    const got = await tb.getInvoice(workspaceId, a.data.id);
    expect(got.data.status).toBe("DRAFT");
    expect(got.data.amountFormatted).toBe("5.00 USDC");
    const list = await tb.listInvoices(workspaceId, { limit: 5 });
    expect(list.data.length).toBeGreaterThanOrEqual(1);
    const csv = await tb.exportCsv(workspaceId, "invoices");
    expect(csv).toContain("SDK-1");
  });

  it("surfaces API errors as typed exceptions with field errors and request ids", async () => {
    const tb = createTallyback({ baseUrl, apiKey });
    await expect(tb.createDraft(workspaceId, { ...input(), amountRaw: "1" })).rejects.toMatchObject(
      {
        name: "TallybackApiError",
        status: 422,
        code: "invalid_terms",
      },
    );
    try {
      await tb.createDraft(workspaceId, { ...input(), amountRaw: "1" });
    } catch (e) {
      expect(e).toBeInstanceOf(TallybackApiError);
      expect((e as TallybackApiError).fieldErrors?.amountRaw).toContain("Enter a USDC amount");
      expect((e as TallybackApiError).requestId).toBeTruthy();
    }
    const wrong = createTallyback({ baseUrl, apiKey: "tbk_00000000_" + "a".repeat(43) });
    await expect(wrong.listInvoices(workspaceId)).rejects.toMatchObject({ status: 401 });
  });

  it("verifies signed webhooks and rejects tampering and stale deliveries", () => {
    const body = JSON.stringify({ id: "evt", type: "invoice.settled" });
    const header = signWebhook("whsec_x", body, 1_700_000_000);
    expect(verifyWebhook("whsec_x", body, header, { nowSeconds: 1_700_000_010 })).toEqual({
      ok: true,
    });
    expect(verifyWebhook("whsec_x", body + "x", header, { nowSeconds: 1_700_000_010 }).ok).toBe(
      false,
    );
    expect(verifyWebhook("whsec_x", body, header, { nowSeconds: 1_700_001_000 })).toEqual({
      ok: false,
      reason: "stale",
    });
  });
});
