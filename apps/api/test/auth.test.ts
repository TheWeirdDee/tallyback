import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { api, login, signSiwe, startStack, WEB_ORIGIN, type Stack } from "./harness";

let s: Stack;
let call: ReturnType<typeof api>;

beforeAll(async () => {
  s = await startStack();
  call = api(s);
}, 120_000);
afterAll(async () => s?.stop());

describe("SIWE sign-in", () => {
  it("creates a session from a valid signed message and sets safe cookies", async () => {
    const { message, signature } = await signSiwe(s, s.dn.accounts.merchant);
    const r = await s.built.app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      payload: { message, signature },
    });
    expect(r.statusCode).toBe(200);
    const sess = r.cookies.find((c) => c.name === "tb_session")!;
    expect(sess.httpOnly).toBe(true);
    expect(sess.sameSite).toBe("Lax");
    expect(sess.path).toBe("/");
    const csrf = r.cookies.find((c) => c.name === "tb_csrf")!;
    expect(csrf.httpOnly).toBeFalsy();
    const body = r.json().data;
    expect(body.user.wallet).toBe(s.dn.accounts.merchant.address.toLowerCase());
    expect(body.workspaces).toHaveLength(1);
  });

  it("rejects a reused nonce (one-time use)", async () => {
    const { message, signature } = await signSiwe(s, s.dn.accounts.payerA);
    const first = await s.built.app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      payload: { message, signature },
    });
    expect(first.statusCode).toBe(200);
    const second = await s.built.app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      payload: { message, signature },
    });
    expect(second.statusCode).toBe(401);
  });

  it("rejects wrong domain, wrong URI, unknown nonce, tampered signature and expired messages", async () => {
    const bad = async (over: Parameters<typeof signSiwe>[2], expected = 401) => {
      const { message, signature } = await signSiwe(s, s.dn.accounts.payerB, over);
      const r = await s.built.app.inject({
        method: "POST",
        url: "/api/v1/auth/verify",
        payload: { message, signature },
      });
      expect(r.statusCode, JSON.stringify(over)).toBe(expected);
    };
    await bad({ domain: "evil.example" });
    await bad({ uri: "https://evil.example" });
    await bad({ nonce: "A".repeat(22) });
    await bad({
      expirationTime: new Date(Date.now() - 60_000),
      issuedAt: new Date(Date.now() - 3_600_000),
    });
    // Signature produced by a different account.
    const a = await signSiwe(s, s.dn.accounts.payerB);
    const other = await s.dn.accounts.payerC.signMessage({ message: a.message });
    const r = await s.built.app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      payload: { message: a.message, signature: other },
    });
    expect(r.statusCode).toBe(401);
    const junk = await s.built.app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      payload: { message: "not a siwe message", signature: "0x00" },
    });
    expect(junk.statusCode).toBe(400);
  });

  it("rotates the session on a new sign-in and revokes the old one", async () => {
    const one = await login(s, s.dn.accounts.merchant);
    expect((await call("GET", "/me", { session: one })).status).toBe(200);
    const { message, signature } = await signSiwe(s, s.dn.accounts.merchant);
    const r = await s.built.app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      headers: { cookie: one.cookie },
      payload: { message, signature },
    });
    expect(r.statusCode).toBe(200);
    expect((await call("GET", "/me", { session: one })).status).toBe(401);
  });

  it("logs out and the cookie stops working", async () => {
    const sess = await login(s, s.dn.accounts.merchant);
    expect((await call("POST", "/auth/logout", { session: sess })).status).toBe(204);
    expect((await call("GET", "/me", { session: sess })).status).toBe(401);
  });

  it("expires idle sessions", async () => {
    const sess = await login(s, s.dn.accounts.merchant);
    const { sessions } = await import("@tallyback/database");
    await s.db.db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await call("GET", "/me", { session: sess })).status).toBe(401);
  });

  it("rate limits nonce issuance", async () => {
    s.limiter.reset();
    let last = 200;
    for (let i = 0; i < 14; i++) last = (await call("POST", "/auth/nonce")).status;
    expect(last).toBe(429);
    const r = await call("POST", "/auth/nonce");
    expect(r.headers["retry-after"]).toBeTruthy();
    expect(r.json!.error!.code).toBe("rate_limited");
  });
});

describe("CSRF and origin protection", () => {
  it("rejects state-changing requests without the CSRF header or with a foreign origin", async () => {
    const sess = await login(s, s.dn.accounts.merchant);
    const noCsrf = await call("POST", "/workspaces", {
      session: sess,
      body: { name: "X" },
      csrf: null,
    });
    expect(noCsrf.status).toBe(403);
    const badCsrf = await call("POST", "/workspaces", {
      session: sess,
      body: { name: "X" },
      csrf: "wrong",
    });
    expect(badCsrf.status).toBe(403);
    const foreign = await call("POST", "/workspaces", {
      session: sess,
      body: { name: "X" },
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    const noOrigin = await call("POST", "/workspaces", {
      session: sess,
      body: { name: "X" },
      origin: null,
    });
    expect(noOrigin.status).toBe(403);
    const ok = await call("POST", "/workspaces", { session: sess, body: { name: "Second" } });
    expect(ok.status).toBe(201);
  });

  it("does not let a cookie satisfy a Bearer request or the reverse", async () => {
    const sess = await login(s, s.dn.accounts.merchant);
    const r = await call("GET", "/workspaces", {
      session: sess,
      bearer: "tbk_00000000_" + "x".repeat(43),
    });
    expect(r.status).toBe(401);
  });
});

describe("tenant isolation", () => {
  it("returns 404 for another wallet's workspace, invoices and keys", async () => {
    const a = await login(s, s.dn.accounts.merchant);
    const b = await login(s, s.dn.accounts.payerA);
    for (const path of [
      `/workspaces/${a.workspaceId}`,
      `/workspaces/${a.workspaceId}/invoices`,
      `/workspaces/${a.workspaceId}/payments`,
      `/workspaces/${a.workspaceId}/keys`,
      `/workspaces/${a.workspaceId}/webhooks`,
      `/workspaces/${a.workspaceId}/analytics`,
      `/workspaces/${a.workspaceId}/export?type=invoices`,
    ]) {
      const r = await call("GET", path, { session: b });
      expect(r.status, path).toBe(404);
    }
    const patch = await call("PATCH", `/workspaces/${a.workspaceId}`, {
      session: b,
      body: { name: "stolen" },
    });
    expect(patch.status).toBe(404);
    expect((await call("GET", `/workspaces/${a.workspaceId}`, { session: a })).status).toBe(200);
  });
});

describe("workspaces and error shape", () => {
  it("validates input with field errors and request ids", async () => {
    const sess = await login(s, s.dn.accounts.merchant);
    const r = await call("POST", "/workspaces", { session: sess, body: { name: "" } });
    expect(r.status).toBe(400);
    expect(r.json!.error!.fieldErrors).toBeTruthy();
    expect((r.json as unknown as { error: { requestId: string } }).error.requestId).toBeTruthy();
    const bad = await call("GET", "/workspaces/not-a-uuid", { session: sess });
    expect([400, 404]).toContain(bad.status);
  });

  it("unknown routes return the standard 404 body without leaking details", async () => {
    const r = await s.built.app.inject({ method: "GET", url: "/api/v1/nope" });
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("not_found");
  });

  it("sets security headers and a strict CORS policy", async () => {
    const r = await s.built.app.inject({
      method: "GET",
      url: "/healthz",
      headers: { origin: "https://evil.example" },
    });
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    const ok = await s.built.app.inject({
      method: "OPTIONS",
      url: "/api/v1/me",
      headers: { origin: WEB_ORIGIN, "access-control-request-method": "GET" },
    });
    expect(ok.headers["access-control-allow-origin"]).toBe(WEB_ORIGIN);
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(r.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
  });
});
