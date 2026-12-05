import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { invoices } from "@tallyback/database";
import { BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID } from "@tallyback/shared";
import { verifyWebhook } from "@tallyback/shared/node";
import { usdcBalance } from "@tallyback/devnet";
import { api, login, pdfText, startStack, USDC, type Session, type Stack } from "./harness";

let s: Stack;
let call: ReturnType<typeof api>;
let sess: Session;
let wid: string;
let receiver: {
  url: string;
  received: { body: string; headers: Record<string, string | string[] | undefined> }[];
  server: Server;
};

const RECIPIENT_BASE = "0x00000000000000000000000000000000000b0b01" as Address;
const RECIPIENT_UNI = "0x00000000000000000000000000000000000b0b02" as Address;
const iso = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

const draftBody = (over: Record<string, unknown> = {}) => ({
  reference: "INV-1001",
  title: '=HYPERLINK("http://evil.example","click")',
  amountRaw: "10000000",
  expiresAt: iso(2),
  acceptedChains: [BASE_SEPOLIA_ID, UNICHAIN_SEPOLIA_ID],
  recipients: { [BASE_SEPOLIA_ID]: RECIPIENT_BASE, [UNICHAIN_SEPOLIA_ID]: RECIPIENT_UNI },
  items: [{ label: "Design work", quantity: "2", unitAmountRaw: "5000000" }],
  customer: { name: "Private Customer", email: "private.customer@example.com" },
  ...over,
});

async function createDraft(key: string, body = draftBody()) {
  return call("POST", `/workspaces/${wid}/invoices`, {
    session: sess,
    body,
    headers: { "idempotency-key": key },
  });
}

async function registerOnChain(draft: { registrationTransaction: { to: string; data: string } }) {
  const hash = await s.dn.lasna.wallet.sendTransaction({
    account: s.dn.accounts.merchant,
    chain: s.dn.lasna.wallet.chain,
    to: draft.registrationTransaction.to as Address,
    data: draft.registrationTransaction.data as Hex,
    gas: 3_000_000n,
  });
  const r = await s.dn.lasna.pub.waitForTransactionReceipt({ hash });
  expect(r.status).toBe("success");
  return hash;
}

async function sendStep(
  chainId: number,
  account: (typeof s.dn.accounts)["payerA"],
  step: { to: string; data: string },
) {
  const c = s.dn.chainOf(chainId);
  const hash = await c.wallet.sendTransaction({
    account,
    chain: c.wallet.chain,
    to: step.to as Address,
    data: step.data as Hex,
    gas: 1_500_000n,
  });
  const r = await c.pub.waitForTransactionReceipt({ hash });
  expect(r.status).toBe("success");
  return hash;
}

beforeAll(async () => {
  s = await startStack();
  call = api(s);
  sess = await login(s, s.dn.accounts.merchant);
  wid = sess.workspaceId;
  const received: typeof receiver.received = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({ body: Buffer.concat(chunks).toString("utf8"), headers: req.headers });
      res.statusCode = 200;
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  receiver = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`,
    received,
    server,
  };
}, 120_000);
afterAll(async () => {
  await new Promise<void>((r) => receiver?.server.close(() => r()));
  await s?.stop();
});

// Cases share one workspace and run faster than a real merchant. Start each with fresh rate-limit
// counters so one case's writes cannot spend the next one's budget; the limits themselves are unchanged.
beforeEach(() => {
  s.limiter.reset();
});

describe("draft validation", () => {
  it("requires an Idempotency-Key", async () => {
    const r = await call("POST", `/workspaces/${wid}/invoices`, {
      session: sess,
      body: draftBody(),
    });
    expect(r.status).toBe(400);
    expect(r.json!.error!.fieldErrors?.["idempotency-key"]).toBeTruthy();
  });

  it("rejects invalid terms with field errors using the exact copy", async () => {
    const tooSmall = await createDraft(
      "k-small-0001",
      draftBody({ amountRaw: "999999", items: undefined }),
    );
    expect(tooSmall.status).toBe(422);
    expect(tooSmall.json!.error!.fieldErrors!.amountRaw).toBe(
      "Enter a USDC amount from 1 to 100,000 with no more than six decimal places.",
    );

    const badRecipient = await createDraft(
      "k-recip-0001",
      draftBody({
        recipients: {
          [BASE_SEPOLIA_ID]: s.dn.manifest.base.escrow.address,
          [UNICHAIN_SEPOLIA_ID]: RECIPIENT_UNI,
        },
      }),
    );
    expect(badRecipient.status).toBe(422);
    expect(badRecipient.json!.error!.fieldErrors![`recipients.${BASE_SEPOLIA_ID}`]).toBe(
      "Enter a valid receiving wallet for this network.",
    );

    const early = await createDraft("k-early-0001", draftBody({ expiresAt: iso(0.1) }));
    expect(early.status).toBe(422);
    expect(early.json!.error!.fieldErrors!.expiresAt).toBeTruthy();

    const mismatch = await createDraft(
      "k-items-0001",
      draftBody({ items: [{ label: "x", quantity: "1", unitAmountRaw: "4000000" }] }),
    );
    expect(mismatch.status).toBe(422);
    expect(mismatch.json!.error!.fieldErrors!.items).toContain("Line items total 4.00 USDC");

    const unselected = await createDraft(
      "k-chain-0001",
      draftBody({ acceptedChains: [BASE_SEPOLIA_ID] }),
    );
    expect(unselected.status).toBe(422);
  });

  it("returns the same draft for concurrent identical requests and 409 for a different body", async () => {
    // One body for all ten: draftBody() stamps expiresAt with the current millisecond, so building it per
    // call made the requests genuinely different whenever they straddled a millisecond (correctly a 409).
    const body = draftBody({ reference: "INV-CONC" });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => createDraft("k-concurrent-1", body)),
    );
    expect(
      results.map((r) => r.status),
      JSON.stringify(results.filter((r) => r.status !== 201).map((r) => r.json)),
    ).toEqual(Array(10).fill(201));
    const ids = new Set(results.map((r) => (r.json!.data as { id: string }).id));
    expect(ids.size).toBe(1);
    const rows = await s.db.db.select().from(invoices).where(eq(invoices.reference, "INV-CONC"));
    expect(rows).toHaveLength(1);
    const diff = await createDraft(
      "k-concurrent-1",
      draftBody({ reference: "INV-CONC", amountRaw: "11000000", items: undefined }),
    );
    expect(diff.status).toBe(409);
    expect(diff.json!.error!.code).toBe("idempotency_key_reused");
  });
});

describe("draft to settlement through the real contracts", () => {
  let draft: {
    id: string;
    publicId: string;
    invoiceId: Hex;
    termsHash: Hex;
    registrationTransaction: { to: string; data: string };
  };
  let winnerDeposit: Hex;
  let loserDeposit: Hex;

  it("creates a draft whose commitment equals the contract's, and keeps it unpayable until activation", async () => {
    const r = await createDraft("k-main-0001");
    expect(r.status).toBe(201);
    draft = r.json!.data as typeof draft;
    expect(draft.registrationTransaction).toMatchObject({ chainId: 5318007, value: "0" });
    const pub = await call("GET", `/public/invoices/${draft.publicId}`);
    expect(pub.status).toBe(200);
    const p = pub.json!.data as { payable: boolean; displayStatus: string; verification: string };
    expect(p.payable).toBe(false);
    expect(p.displayStatus).toBe("DRAFT");
    // The public view never exposes private metadata.
    expect(JSON.stringify(pub.json)).not.toContain("private.customer");
    expect(JSON.stringify(pub.json)).not.toContain("Private Customer");
  });

  it("registers on chain, activates both escrows, and becomes payable only then", async () => {
    const tx = await registerOnChain(draft);
    const hint = await call("POST", `/workspaces/${wid}/invoices/${draft.id}/registration`, {
      session: sess,
      body: { txHash: tx },
    });
    expect(hint.status).toBe(202);
    expect((hint.json!.data as { verified: boolean }).verified).toBe(true);
    await s.sync();
    const inv = await call("GET", `/workspaces/${wid}/invoices/${draft.id}`, { session: sess });
    const v = inv.json!.data as {
      status: string;
      payable: boolean;
      chains: { openState: string }[];
    };
    expect(v.status).toBe("OPEN");
    expect(v.payable).toBe(true);
    expect(v.chains.every((c) => c.openState === "ACKED")).toBe(true);
    const pub = (await call("GET", `/public/invoices/${draft.publicId}`)).json!.data as {
      payable: boolean;
      verification: string;
      chainOptions: unknown[];
    };
    expect(pub.payable).toBe(true);
    expect(pub.verification).toBe("MATCH");
    expect(pub.chainOptions).toHaveLength(2);
  });

  it("disables payment when the stored terms no longer match the chain", async () => {
    await s.db.db.update(invoices).set({ amountRaw: "9999999" }).where(eq(invoices.id, draft.id));
    const pub = (await call("GET", `/public/invoices/${draft.publicId}`)).json!.data as {
      payable: boolean;
      verification: string;
    };
    expect(pub.verification).toBe("MISMATCH");
    expect(pub.payable).toBe(false);
    const prep = await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
      body: {
        chainId: BASE_SEPOLIA_ID,
        payer: s.dn.accounts.payerA.address,
        amountRaw: "10000000",
      },
    });
    expect(prep.status).toBe(400);
    await s.db.db.update(invoices).set({ amountRaw: "10000000" }).where(eq(invoices.id, draft.id));
    expect(
      ((await call("GET", `/public/invoices/${draft.publicId}`)).json!.data as { payable: boolean })
        .payable,
    ).toBe(true);
  });

  it("prepares an exact approval and a simulated deposit, and previews the outcome", async () => {
    const prep = await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
      body: {
        chainId: BASE_SEPOLIA_ID,
        payer: s.dn.accounts.payerA.address,
        amountRaw: "25000000",
      },
    });
    expect(prep.status).toBe(200);
    const d = prep.json!.data as {
      needsApproval: boolean;
      steps: { type: string; simulated: string; to: string; data: string }[];
      warnings: string[];
      outcomePreview: string;
    };
    expect(d.needsApproval).toBe(true);
    expect(d.steps.map((x) => x.type)).toEqual(["approve", "deposit"]);
    expect(d.outcomePreview).toBe("EXCESS");
    expect(d.warnings).toContain("EXCESS_RETURNED");
    // Approval is for the exact amount, never unlimited.
    expect(BigInt("0x" + d.steps[0]!.data.slice(-64))).toBe(25_000_000n);
    // Bad inputs.
    expect(
      (
        await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
          body: { chainId: 1, payer: s.dn.accounts.payerA.address, amountRaw: "1" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
          body: { chainId: BASE_SEPOLIA_ID, payer: s.dn.accounts.payerA.address, amountRaw: "0" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
          body: { chainId: BASE_SEPOLIA_ID, payer: "0x123", amountRaw: "5" },
        })
      ).status,
    ).toBe(400);
  });

  it("settles a real race: both escrows hold deposits before the decision, one winner with excess, one loser", async () => {
    // Webhook endpoint under test.
    const hook = await call("POST", `/workspaces/${wid}/webhooks`, {
      session: sess,
      body: { url: receiver.url, events: ["*"] },
    });
    expect(hook.status).toBe(201);
    const secret = (hook.json!.data as { secret: string }).secret;
    (globalThis as { __secret?: string }).__secret = secret;

    s.tx.holdObserve = true;
    s.tx.holdDeliver = true;
    const prepA = (
      await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
        body: {
          chainId: BASE_SEPOLIA_ID,
          payer: s.dn.accounts.payerA.address,
          amountRaw: "25000000",
        },
      })
    ).json!.data as { steps: { to: string; data: string }[] };
    for (const step of prepA.steps) await sendStep(BASE_SEPOLIA_ID, s.dn.accounts.payerA, step);
    const prepB = (
      await call("POST", `/public/invoices/${draft.publicId}/payment-transaction`, {
        body: {
          chainId: UNICHAIN_SEPOLIA_ID,
          payer: s.dn.accounts.payerB.address,
          amountRaw: "10000000",
        },
      })
    ).json!.data as { steps: { to: string; data: string }[] };
    for (const step of prepB.steps) await sendStep(UNICHAIN_SEPOLIA_ID, s.dn.accounts.payerB, step);
    expect(
      await usdcBalance(s.dn, BASE_SEPOLIA_ID, s.dn.manifest.base.escrow.address as Address),
    ).toBe(25n * USDC);
    expect(
      await usdcBalance(
        s.dn,
        UNICHAIN_SEPOLIA_ID,
        s.dn.manifest.unichain.escrow.address as Address,
      ),
    ).toBe(10n * USDC);
    s.tx.holdObserve = false;
    s.tx.holdDeliver = false;
    await s.sync();
    for (let i = 0; i < 3; i++) await s.worker.cycle();

    const pays = (await call("GET", `/workspaces/${wid}/payments`, { session: sess })).json!
      .data as { depositId: Hex; chainId: number; status: string; winner: boolean }[];
    expect(pays).toHaveLength(2);
    const win = pays.find((p) => p.winner);
    const lose = pays.find((p) => !p.winner);
    // Either order can win in a genuine race; the invariants are what matter.
    expect(win).toBeTruthy();
    expect(win!.status).toMatch(/SETTLED/);
    expect(lose!.status).toBe("REFUNDED");
    winnerDeposit = win!.depositId;
    loserDeposit = lose!.depositId;
    const total =
      (await usdcBalance(s.dn, BASE_SEPOLIA_ID, RECIPIENT_BASE)) +
      (await usdcBalance(s.dn, UNICHAIN_SEPOLIA_ID, RECIPIENT_UNI));
    expect(total).toBe(10n * USDC);

    const inv = (await call("GET", `/workspaces/${wid}/invoices/${draft.id}`, { session: sess }))
      .json!.data as {
      status: string;
      payable: boolean;
      totals: { confirmedPrincipalRaw: string; refundedRaw: string; pendingEscrowRaw: string };
    };
    expect(inv.status).toBe("PAID");
    expect(inv.payable).toBe(false);
    expect(inv.totals.confirmedPrincipalRaw).toBe("10000000");
    expect(BigInt(inv.totals.refundedRaw)).toBe(
      winnerChain(win!.chainId) === "base"
        ? 25n * USDC - 10n * USDC + 10n * USDC
        : 15n * USDC +
            10n * USDC -
            15n * USDC +
            (win!.chainId === BASE_SEPOLIA_ID ? 0n : 25n * USDC - 15n * USDC),
    );
    expect(inv.totals.pendingEscrowRaw).toBe("0");

    // The public checkout agrees with the merchant view: paid only once the release is confirmed, never payable again.
    const pub = (await call("GET", `/public/invoices/${draft.publicId}`)).json!.data as {
      displayStatus: string;
      payable: boolean;
    };
    expect(pub.displayStatus).toBe("PAID");
    expect(pub.payable).toBe(false);
  });

  it("shows payments, refunds and analytics reconciled to chain facts", async () => {
    const refunds = (await call("GET", `/workspaces/${wid}/refunds`, { session: sess })).json!
      .data as { status: string; kind: string; amountRaw: string }[];
    expect(refunds.length).toBeGreaterThanOrEqual(1);
    expect(refunds.every((r) => r.status === "RETURNED")).toBe(true);
    const a = (await call("GET", `/workspaces/${wid}/analytics`, { session: sess })).json!.data as {
      confirmedPrincipalRaw: string;
      refundedRaw: string;
      pendingLiabilityRaw: string;
      timing: { sampleSize: number; p50Seconds: number | null; note: string | null };
      observedFees: unknown[];
      feesNote: string;
    };
    expect(a.confirmedPrincipalRaw).toBe("10000000");
    expect(BigInt(a.refundedRaw) + BigInt(a.confirmedPrincipalRaw)).toBe(35n * USDC);
    expect(a.pendingLiabilityRaw).toBe("0");
    expect(a.timing.sampleSize).toBeGreaterThanOrEqual(2);
    expect(a.timing.p50Seconds).not.toBeNull();
    expect(a.observedFees).toEqual([]);
    expect(a.feesNote).toContain("No fee samples");

    // Pagination is stable and the cursor cannot be forged.
    const p1 = await call("GET", `/workspaces/${wid}/payments?limit=1`, { session: sess });
    const next = p1.json!.meta!.nextCursor as string;
    expect(next).toBeTruthy();
    const p2 = await call(
      "GET",
      `/workspaces/${wid}/payments?limit=1&cursor=${encodeURIComponent(next)}`,
      { session: sess },
    );
    expect((p2.json!.data as { depositId: string }[])[0]!.depositId).not.toBe(
      (p1.json!.data as { depositId: string }[])[0]!.depositId,
    );
    expect(
      (
        await call(
          "GET",
          `/workspaces/${wid}/payments?cursor=${encodeURIComponent(next.slice(0, -3) + "AAA")}`,
          { session: sess },
        )
      ).status,
    ).toBe(400);
    expect(
      (await call("GET", `/workspaces/${wid}/payments?cursor=garbage`, { session: sess })).status,
    ).toBe(400);

    const detail = await call("GET", `/workspaces/${wid}/payments/${winnerDeposit}`, {
      session: sess,
    });
    const d = detail.json!.data as {
      operations: { kind: string; state: string; destinationTx: { explorerUrl: string } | null }[];
    };
    expect(
      d.operations.some((o) => o.kind === "Release" && o.state === "Acked" && o.destinationTx),
    ).toBe(true);
  });

  it("exports CSV that neutralises spreadsheet formulas and reconciles to the detail views", async () => {
    const inv = await call("GET", `/workspaces/${wid}/export?type=invoices`, { session: sess });
    expect(inv.status).toBe(200);
    expect(inv.headers["content-type"]).toContain("text/csv");
    const text = inv.raw.body;
    expect(text).toContain("\"'=HYPERLINK(");
    expect(text).not.toMatch(/(^|,)=HYPERLINK/);
    expect(text).not.toContain("private.customer");
    const pay = (
      await call("GET", `/workspaces/${wid}/export?type=payments`, { session: sess })
    ).raw.body
      .trim()
      .split("\r\n");
    expect(pay).toHaveLength(3);
    expect(pay[0]).toContain("received_raw");
    const ref = (
      await call("GET", `/workspaces/${wid}/export?type=refunds`, { session: sess })
    ).raw.body
      .trim()
      .split("\r\n");
    expect(ref.length).toBeGreaterThanOrEqual(2);
    expect(
      (await call("GET", `/workspaces/${wid}/export?type=bogus`, { session: sess })).status,
    ).toBe(400);
  });

  it("serves a readable invoice document and a verified-state receipt without private data", async () => {
    const doc = await call("GET", `/workspaces/${wid}/invoices/${draft.id}/document`, {
      session: sess,
    });
    expect(doc.status).toBe(200);
    expect(doc.headers["content-type"]).toBe("application/pdf");
    expect(doc.raw.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    const docText = pdfText(doc.raw.rawPayload);
    expect(docText).toContain("TESTNET");
    expect(docText).toContain("Invoice INV-1001");
    expect(docText).toContain("Amount due: 10.00 USDC");
    expect(docText).not.toContain("private.customer");

    const rc = await call(
      "GET",
      `/public/invoices/${draft.publicId}/deposits/${loserDeposit}/receipt`,
    );
    expect(rc.status).toBe(200);
    expect(rc.raw.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    const rcText = pdfText(rc.raw.rawPayload);
    expect(rcText).toContain("Generated from on-chain records");
    expect(rcText).toContain("Returned to sender (confirmed): 10.00 USDC");
    expect(rcText).toContain("Testnet only");
    expect(rcText).not.toContain("private.customer");

    const pub = await call("GET", `/public/invoices/${draft.publicId}/deposits/${loserDeposit}`);
    expect(pub.status).toBe(200);
    const pd = pub.json!.data as {
      decision: string;
      reason: string;
      refundTx: { explorerUrl: string } | null;
      status: string;
    };
    expect(pd.decision).toBe("REFUND");
    expect(pd.reason).toBe("Duplicate");
    expect(pd.status).toBe("REFUNDED");
    expect(pd.refundTx?.explorerUrl).toMatch(/^https:\/\/.+\/tx\/0x[0-9a-f]{64}$/);
    // A deposit id from elsewhere is not visible through this invoice.
    expect(
      (await call("GET", `/public/invoices/${draft.publicId}/deposits/0x${"ab".repeat(32)}`))
        .status,
    ).toBe(404);
    expect((await call("GET", `/public/invoices/${"x".repeat(32)}`)).status).toBe(404);
  });

  it("delivers signed settled and refund webhooks that verify with the one-time secret", async () => {
    const secret = (globalThis as { __secret?: string }).__secret!;
    for (let i = 0; i < 4; i++) await s.worker.cycle();
    const types = receiver.received.map((r) => JSON.parse(r.body).type as string);
    // The endpoint was created after activation, so it receives what happened from then on.
    expect(types).toContain("deposit.received");
    expect(types).toContain("deposit.decided");
    expect(types).toContain("invoice.settled");
    expect(types).toContain("refund.completed");
    expect(types.filter((t) => t === "invoice.settled")).toHaveLength(1);
    for (const r of receiver.received) {
      expect(verifyWebhook(secret, r.body, r.headers["tallyback-signature"] as string)).toEqual({
        ok: true,
      });
    }
    const settled = receiver.received
      .map((r) => JSON.parse(r.body))
      .find((b) => b.type === "invoice.settled");
    expect(settled.workspaceId).toBe(wid);
    expect(settled.data).toMatchObject({
      invoiceId: draft.invoiceId,
      status: "PAID",
      amountRaw: "10000000",
    });
    expect(JSON.stringify(settled)).not.toContain("private.customer");

    // Redelivery keeps the same event id and body.
    const before = receiver.received.length;
    const hooks = (await call("GET", `/workspaces/${wid}/webhooks`, { session: sess })).json!
      .data as { id: string }[];
    const re = await call(
      "POST",
      `/workspaces/${wid}/webhooks/${hooks[0]!.id}/redeliver/${settled.id}`,
      { session: sess },
    );
    expect(re.status).toBe(202);
    await s.worker.cycle();
    const redelivered = receiver.received.slice(before).map((r) => JSON.parse(r.body));
    expect(redelivered).toHaveLength(1);
    expect(redelivered[0].id).toBe(settled.id);
    const deliveries = (
      await call("GET", `/workspaces/${wid}/webhooks/${hooks[0]!.id}/deliveries`, { session: sess })
    ).json!.data as { eventId: string; statusCode: number | null }[];
    expect(deliveries.filter((d) => d.eventId === settled.id).length).toBeGreaterThanOrEqual(2);
  });
});

function winnerChain(id: number): "base" | "uni" {
  return id === BASE_SEPOLIA_ID ? "base" : "uni";
}

describe("scoped API keys", () => {
  it("issues a one-time secret, enforces scopes and tenancy, and revokes immediately", async () => {
    const create = await call("POST", `/workspaces/${wid}/keys`, {
      session: sess,
      body: { name: "read only", scopes: ["invoices:read"] },
    });
    expect(create.status).toBe(201);
    const { key, secret } = create.json!.data as {
      key: { id: string; keyPrefix: string };
      secret: string;
    };
    expect(secret.startsWith(key.keyPrefix + "_")).toBe(true);
    const list = (await call("GET", `/workspaces/${wid}/keys`, { session: sess })).json!
      .data as Record<string, unknown>[];
    // The list must never carry the secret, nor any field that looks like one.
    expect(JSON.stringify(list)).not.toContain(secret);
    for (const k of list) {
      expect(Object.keys(k)).not.toContain("secret");
      expect(Object.keys(k)).not.toContain("secretHash");
    }

    expect((await call("GET", `/workspaces/${wid}/invoices`, { bearer: secret })).status).toBe(200);
    expect(
      (
        await call("POST", `/workspaces/${wid}/invoices`, {
          bearer: secret,
          body: draftBody({ reference: "KEY-1" }),
          headers: { "idempotency-key": "key-write-0001" },
        })
      ).status,
    ).toBe(403);
    expect((await call("GET", `/workspaces/${wid}/payments`, { bearer: secret })).status).toBe(403);
    expect((await call("GET", `/workspaces/${wid}/keys`, { bearer: secret })).status).toBe(403);
    expect(
      (
        await call("POST", `/workspaces/${wid}/webhooks`, {
          bearer: secret,
          body: { url: receiver.url, events: ["*"] },
        })
      ).status,
    ).toBe(403);
    const other = await login(s, s.dn.accounts.payerC);
    expect(
      (await call("GET", `/workspaces/${other.workspaceId}/invoices`, { bearer: secret })).status,
    ).toBe(404);
    expect(
      (await call("GET", `/workspaces/${wid}/invoices`, { bearer: secret.slice(0, -2) + "zz" }))
        .status,
    ).toBe(401);

    const w = await call("POST", `/workspaces/${wid}/keys`, {
      session: sess,
      body: { name: "writer", scopes: ["invoices:write", "invoices:read"] },
    });
    const writeSecret = (w.json!.data as { secret: string }).secret;
    const made = await call("POST", `/workspaces/${wid}/invoices`, {
      bearer: writeSecret,
      body: draftBody({ reference: "KEY-2" }),
      headers: { "idempotency-key": "key-write-0002" },
    });
    expect(made.status).toBe(201);
    // Keys cannot request the owner-only cancellation transaction.
    const id = (made.json!.data as { id: string }).id;
    expect(
      (
        await call("POST", `/workspaces/${wid}/invoices/${id}/cancel-transaction`, {
          bearer: writeSecret,
        })
      ).status,
    ).toBe(403);

    expect(
      (await call("DELETE", `/workspaces/${wid}/keys/${key.id}`, { session: sess })).status,
    ).toBe(204);
    expect((await call("GET", `/workspaces/${wid}/invoices`, { bearer: secret })).status).toBe(401);
  });
});

describe("cancellation transaction", () => {
  it("returns an unsigned cancel only while the invoice can still be cancelled", async () => {
    const d = (await createDraft("k-cancel-0001", draftBody({ reference: "INV-CANCEL" }))).json!
      .data as { id: string; registrationTransaction: { to: string; data: string } };
    expect(
      (
        await call("POST", `/workspaces/${wid}/invoices/${d.id}/cancel-transaction`, {
          session: sess,
        })
      ).status,
    ).toBe(409);
    await registerOnChain(d);
    await s.sync();
    const c = await call("POST", `/workspaces/${wid}/invoices/${d.id}/cancel-transaction`, {
      session: sess,
    });
    expect(c.status).toBe(200);
    const tx = c.json!.data as { transaction: { to: string; data: string }; warning: string };
    expect(tx.warning).toBe(
      "Cancel this unpaid invoice? A payment already accepted by Reactive will still settle.",
    );
    const hash = await s.dn.lasna.wallet.sendTransaction({
      account: s.dn.accounts.merchant,
      chain: s.dn.lasna.wallet.chain,
      to: tx.transaction.to as Address,
      data: tx.transaction.data as Hex,
      gas: 2_000_000n,
    });
    await s.dn.lasna.pub.waitForTransactionReceipt({ hash });
    await s.sync();
    const view = (await call("GET", `/workspaces/${wid}/invoices/${d.id}`, { session: sess })).json!
      .data as { status: string };
    expect(view.status).toBe("CANCELLED");
    expect(
      (
        await call("POST", `/workspaces/${wid}/invoices/${d.id}/cancel-transaction`, {
          session: sess,
        })
      ).status,
    ).toBe(409);
  });

  it("freezes payment terms after registration but allows internal notes and tags", async () => {
    const list = (
      await call("GET", `/workspaces/${wid}/invoices?search=INV-1001`, { session: sess })
    ).json!.data as { id: string }[];
    const id = list[0]!.id;
    expect(
      (
        await call("PATCH", `/workspaces/${wid}/invoices/${id}`, {
          session: sess,
          body: { amountRaw: "20000000" },
        })
      ).status,
    ).toBe(409);
    const ok = await call("PATCH", `/workspaces/${wid}/invoices/${id}`, {
      session: sess,
      body: { note: "paid by acme", tags: ["acme"] },
    });
    expect(ok.status).toBe(200);
    expect((ok.json!.data as { invoice: { tags: string[] } }).invoice.tags).toEqual(["acme"]);
  });

  it("edits a draft and recomputes the commitment", async () => {
    const d = (await createDraft("k-edit-00001", draftBody({ reference: "INV-EDIT" }))).json!
      .data as { id: string; termsHash: Hex; invoiceId: Hex };
    const r = await call("PATCH", `/workspaces/${wid}/invoices/${d.id}`, {
      session: sess,
      body: {
        amountRaw: "20000000",
        items: [{ label: "Bigger", quantity: "1", unitAmountRaw: "20000000" }],
      },
    });
    expect(r.status).toBe(200);
    const data = r.json!.data as {
      invoice: { amountRaw: string; termsHash: string };
      registrationTransaction: { data: string };
    };
    expect(data.invoice.amountRaw).toBe("20000000");
    expect(data.invoice.termsHash).not.toBe(d.termsHash);
    expect(data.registrationTransaction.data).toMatch(/^0x/);
  });
});

describe("analytics empty state and filters", () => {
  it("reports no samples for a fresh workspace instead of zeros as measurements", async () => {
    const ws = await call("POST", "/workspaces", { session: sess, body: { name: "Empty" } });
    const id = (ws.json!.data as { id: string }).id;
    const a = (await call("GET", `/workspaces/${id}/analytics`, { session: sess })).json!.data as {
      timing: { sampleSize: number; p50Seconds: number | null; note: string };
      depositCount: number;
    };
    expect(a.depositCount).toBe(0);
    expect(a.timing.sampleSize).toBe(0);
    expect(a.timing.p50Seconds).toBeNull();
    expect(a.timing.note).toBe("Not enough completed payments");
  });

  it("filters invoices by status, chain and search", async () => {
    const paid = (await call("GET", `/workspaces/${wid}/invoices?status=PAID`, { session: sess }))
      .json!.data as unknown[];
    expect(paid).toHaveLength(1);
    const cancelled = (
      await call("GET", `/workspaces/${wid}/invoices?status=CANCELLED`, { session: sess })
    ).json!.data as unknown[];
    expect(cancelled).toHaveLength(1);
    const drafts = (
      await call("GET", `/workspaces/${wid}/invoices?status=DRAFT`, { session: sess })
    ).json!.data as unknown[];
    expect(drafts.length).toBeGreaterThanOrEqual(2);
    expect(
      (
        (await call("GET", `/workspaces/${wid}/invoices?search=%25`, { session: sess })).json!
          .data as unknown[]
      ).length,
    ).toBe(0);
    expect(
      (await call("GET", `/workspaces/${wid}/invoices?chain=1`, { session: sess })).status,
    ).toBe(400);
  });
});

describe("OpenAPI and system endpoints", () => {
  it("publishes an OpenAPI 3.1 document covering every route", async () => {
    const r = await s.built.app.inject({ method: "GET", url: "/openapi.json" });
    expect(r.statusCode).toBe(200);
    const spec = r.json() as {
      openapi: string;
      paths: Record<string, Record<string, { security?: unknown[]; responses: object }>>;
      components: { securitySchemes: object };
    };
    expect(spec.openapi).toBe("3.1.0");
    for (const p of [
      "/api/v1/auth/nonce",
      "/api/v1/workspaces/{wid}/invoices",
      "/api/v1/public/invoices/{publicId}",
      "/api/v1/public/health",
      "/api/v1/public/proof/{runId}",
      "/healthz",
      "/readyz",
    ]) {
      expect(spec.paths[p], p).toBeTruthy();
    }
    expect(spec.paths["/api/v1/workspaces/{wid}/invoices"]!.post!.security).toEqual([
      { cookieAuth: [] },
      { bearerAuth: [] },
    ]);
    expect(spec.paths["/api/v1/public/invoices/{publicId}"]!.get!.security).toEqual([]);
    expect(Object.keys(spec.components.securitySchemes)).toEqual(["cookieAuth", "bearerAuth"]);
  });

  it("reports health and readiness honestly", async () => {
    expect((await s.built.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    expect((await s.built.app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    const h = (await call("GET", "/public/health")).json!.data as {
      overall: string;
      chains: {
        chainId: number;
        status: string;
        sampledAt: string | null;
        reasons: string[];
        details: Record<string, unknown> | null;
      }[];
      deployment: { kind: string };
    };
    expect(h.chains).toHaveLength(3);
    expect(h.chains.every((c) => c.sampledAt !== null)).toBe(true);
    const lasna = h.chains.find((c) => c.chainId === 5318007)!;
    // The local harness has no Reactive RPC, so subscriptions cannot be confirmed: that must be said.
    expect(lasna.details?.subscriptions).toBe("unknown");
    expect(lasna.reasons.join(" ")).toContain("Subscriptions could not be confirmed");
    expect(h.deployment.kind).toBe("isolated-test");
  });
});
