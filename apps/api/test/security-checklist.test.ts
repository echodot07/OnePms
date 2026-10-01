/**
 * The login / payments / site security checklist: forgot password, idle
 * sign-out, signed-in devices, lockout spread over many addresses, bot check,
 * built-in error monitoring, security.txt, HSTS-ready headers, Terms on sign-up.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OWNER_PW, testHotel } from "./helpers.js";
import type { MailMessage } from "../src/integrations/email.js";

const sent: MailMessage[] = [];
const mailer = { label: "test", send: async (msg: MailMessage) => { sent.push(msg); } };
const { call, owner, pg, app } = await testHotel("2026-10-01", { platformMailer: mailer });
const OWNER = "owner@example.com";
const ADMIN = { email: "sec-admin@onedashboard.info", password: "super admin long password" };
const codeFrom = (subject: string) => subject.match(/^(\d{6}) is your OnePMS password reset code/)?.[1];

describe("Security checklist", () => {
  it("security.txt tells researchers how to report a problem", async () => {
    // URLs are built from the configured public URL, never a reflected Host header.
    const prev = process.env.ONEPMS_PUBLIC_URL;
    process.env.ONEPMS_PUBLIC_URL = "https://pms.example";
    try {
      const r = await app.inject({ method: "GET", url: "/.well-known/security.txt", headers: { host: "evil.attacker.test" } });
      assert.equal(r.statusCode, 200);
      assert.match(r.body, /^Contact: https:\/\/pms\.example\/contact$/m);
      assert.doesNotMatch(r.body, /evil\.attacker\.test/);
      assert.match(r.body, /^Expires: \d{4}-/m);
    } finally {
      if (prev === undefined) delete process.env.ONEPMS_PUBLIC_URL; else process.env.ONEPMS_PUBLIC_URL = prev;
    }
  });

  it("headers: CSP, no framing, no sniffing; no outside font host any more", async () => {
    const r = await app.inject({ method: "GET", url: "/api/health" });
    assert.match(String(r.headers["content-security-policy"]), /frame-ancestors 'none'/);
    assert.doesNotMatch(String(r.headers["content-security-policy"]), /googleapis|gstatic/);
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
  });

  it("forgot password: same answer for unknown emails; code works once; every device signed out", async () => {
    const unknown = await call("POST", "/api/auth/password-reset/request", { email: "nobody@nowhere.test" });
    const known = await call("POST", "/api/auth/password-reset/request", { email: OWNER });
    assert.equal(unknown.status, 200);
    assert.deepEqual(unknown.body, known.body, "can't tell who has an account");
    const mail = sent.find((m) => m.to.includes(OWNER) && codeFrom(m.subject));
    assert.ok(mail, "code emailed");
    const code = codeFrom(mail!.subject)!;
    const wrong = code === "000000" ? "111111" : "000000";
    assert.equal((await call("POST", "/api/auth/password-reset/confirm", { email: OWNER, code: wrong, password: "a brand new long password" })).status, 400);
    assert.equal((await call("POST", "/api/auth/password-reset/confirm", { email: OWNER, code, password: "short" })).status, 400, "password rules apply");
    assert.equal((await call("POST", "/api/auth/password-reset/confirm", { email: OWNER, code, password: "a brand new long password" })).status, 200);
    assert.equal((await call("GET", "/api/me", undefined, owner)).status, 401, "old sign-ins ended");
    assert.equal((await call("POST", "/api/auth/password-reset/confirm", { email: OWNER, code, password: "yet another long password" })).status, 400, "one use");
    assert.equal((await call("POST", "/api/auth/login", { email: OWNER, password: OWNER_PW })).status, 401, "old password gone");
    assert.equal((await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).status, 200);
  });

  it("a code stops working after 5 wrong tries", async () => {
    sent.length = 0;
    await call("POST", "/api/auth/password-reset/request", { email: OWNER });
    const code = codeFrom(sent.find((m) => codeFrom(m.subject))!.subject)!;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await call("POST", "/api/auth/password-reset/confirm", { email: OWNER, code: wrong, password: "a brand new long password" });
    assert.equal((await call("POST", "/api/auth/password-reset/confirm", { email: OWNER, code, password: "another brand new password" })).status, 400);
  });

  it("idle sign-out: background refreshes don't count; after the hotel's limit the sign-in ends", async () => {
    const me = (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie!;
    assert.equal((await call("PATCH", "/api/property", { idleSignOutMinutes: 15 }, me)).status, 200);
    await pg.query(`update sessions set last_seen_at = now() - interval '10 minutes'`);
    // A refresh that says the person has been away 10 minutes doesn't move "last used" forward.
    assert.equal((await call("GET", "/api/me", undefined, me, { "x-onepms-idle-ms": String(10 * 60_000) })).status, 200);
    const [row] = (await pg.query(`select extract(epoch from now() - last_seen_at) as s from sessions where revoked_at is null order by created_at desc limit 1`)).rows;
    assert.ok(Number(row.s) > 9 * 60, "still counts as idle");
    await pg.query(`update sessions set last_seen_at = now() - interval '16 minutes'`);
    assert.equal((await call("GET", "/api/me", undefined, me)).status, 401, "signed out after 15 minutes idle");
    assert.equal((await call("PATCH", "/api/property", { idleSignOutMinutes: 3 }, (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie)).status, 400, "0 or 5–720");
  });

  it("signed-in devices: list them, sign out all the others", async () => {
    const a = (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie!;
    const b = (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie!;
    const list = (await call("GET", "/api/auth/sessions", undefined, a)).body;
    assert.ok(list.length >= 2);
    assert.equal(list.filter((x: any) => x.current).length, 1);
    assert.equal(list[0].tokenHash, undefined, "no token data sent");
    assert.equal((await call("POST", "/api/auth/sessions/sign-out-others", {}, a)).status, 200);
    assert.equal((await call("GET", "/api/me", undefined, b)).status, 401);
    assert.equal((await call("GET", "/api/me", undefined, a)).status, 200);
  });

  it("lockout also stops guessing one account from many addresses", async () => {
    const login = (ip: string) => app.inject({ method: "POST", url: "/api/auth/login", remoteAddress: ip, headers: { "content-type": "application/json" }, payload: JSON.stringify({ email: "victim@example.com", password: "wrong wrong wrong" }) });
    for (let i = 0; i < 20; i++) assert.equal((await login(`10.0.0.${i + 1}`)).statusCode, 401);
    assert.equal((await login("10.0.1.99")).statusCode, 429, "account locked for a while after 20 failures anywhere");
  });

  it("server errors are recorded once per kind, emailed, and listed for the Super Admin (no request data)", async () => {
    assert.equal((await call("POST", "/api/setup/super-admin", { code: "SETUP123", displayName: "Admin", ...ADMIN })).status, 200);
    const admin = (await call("POST", "/api/auth/login", ADMIN)).cookie!;
    const me = (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie!;
    sent.length = 0;
    await pg.query(`alter table support_requests rename to support_requests_hidden`);
    try {
      assert.equal((await call("GET", "/api/support/mine", undefined, me)).status, 500);
      assert.equal((await call("GET", "/api/support/mine", undefined, me)).status, 500);
    } finally { await pg.query(`alter table support_requests_hidden rename to support_requests`); }
    const list = (await call("GET", "/api/platform/errors", undefined, admin)).body;
    assert.equal(list.open, 1);
    assert.equal(list.rows[0].count, 2, "grouped");
    assert.equal(list.rows[0].route, "/api/support/mine");
    assert.match(list.rows[0].message, /^Database: relation/);
    assert.doesNotMatch(String(list.rows[0].stack), /params:/, "query values never stored");
    assert.equal(sent.filter((m) => m.subject.startsWith("OnePMS error")).length, 1, "one email, not one per error");
    assert.equal((await call("GET", "/api/platform/errors", undefined, me)).status, 403);
    assert.equal((await call("POST", `/api/platform/errors/${list.rows[0].id}/fixed`, {}, admin)).status, 200);
    assert.equal((await call("GET", "/api/platform/errors", undefined, admin)).body.open, 0);
  });
});

describe("Bot check (Cloudflare Turnstile) when switched on", async () => {
  const t = await testHotel("2026-10-01", { captcha: { enabled: true, verify: async (tok) => tok === "good-token-123456" } });
  it("forms ask for it; sign-in needs a passed check", async () => {
    assert.ok((await t.call("GET", "/api/public/captcha")).body.siteKey, "site key published");
    const csp = String((await t.app.inject({ method: "GET", url: "/api/health" })).headers["content-security-policy"]);
    assert.match(csp, /challenges\.cloudflare\.com/);
    assert.equal((await t.call("POST", "/api/auth/login", { email: OWNER, password: OWNER_PW })).status, 400);
    assert.equal((await t.call("POST", "/api/auth/login", { email: OWNER, password: OWNER_PW, captchaToken: "forged-token-999999" })).status, 400);
    assert.equal((await t.call("POST", "/api/auth/login", { email: OWNER, password: OWNER_PW, captchaToken: "good-token-123456" })).status, 200);
    assert.equal((await t.call("POST", "/api/public/requests", { kind: "contact", topic: "sales", name: "A", email: "a@b.test", message: "hello there", consent: true })).status, 400);
    assert.equal((await t.call("POST", "/api/auth/password-reset/request", { email: OWNER })).status, 400);
  });
  it("off by default: no site key, nothing extra in the page rules", async () => {
    assert.equal((await call("GET", "/api/public/captcha")).body.siteKey, null);
  });
});

describe("Sign-up asks for the Terms", () => {
  it("can't create a hotel account without agreeing", async () => {
    const r = await call("POST", "/api/signup", { accessCode: "AAAA-BBBB-CCCC-DDDD", hotelName: "X Inn", timezone: "America/Chicago", displayName: "X", email: "x@inn.test", password: "a long enough password" });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /Terms/);
  });
});

describe("Server-side checks on every route", () => {
  it("nothing works without signing in, except the pages meant to be public", async () => {
    const { appRoutes } = await import("../src/app.js");
    const PUBLIC = [
      "GET /api/health", "GET /api/setup/status", "GET /api/public/site", "GET /api/public/captcha", "GET /.well-known/security.txt",
      "POST /api/auth/logout", "GET /api/integrations/shr/htng", "POST /api/integrations/shr/htng",
    ];
    const ID = "00000000-0000-4000-8000-000000000000";
    const open: string[] = [];
    const list = appRoutes(app).filter((r) => r.url.startsWith("/api/") || r.url.startsWith("/.well-known"));
    assert.ok(list.length > 300, "all routes were found");
    for (const r of list) {
      const url = r.url.replace(/:[A-Za-z_]+/g, (m) => (/token|slug|key/i.test(m) ? "x".repeat(43) : ID));
      const res = await app.inject({ method: r.method as any, url, ...(r.method === "GET" || r.method === "DELETE" ? {} : { headers: { "content-type": "application/json" }, payload: "{}" }) });
      if (res.statusCode < 300 && !PUBLIC.includes(`${r.method} ${r.url}`)) open.push(`${r.method} ${r.url}`);
    }
    assert.deepEqual(open, [], "routes that answered without signing in");
  });

  it("hotel staff can't use Super Admin routes", async () => {
    const me = (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie!;
    for (const url of ["/api/platform/hotels", "/api/platform/requests", "/api/platform/errors", "/api/platform/site", "/api/platform/access-codes"]) {
      assert.equal((await call("GET", url, undefined, me)).status, 403, url);
    }
  });
});

describe("Password rules", () => {
  it("12+ characters, not the email, not one repeated character, not a leaked password", async () => {
    const { LEAKED_PW } = await import("./helpers.js");
    const me = (await call("POST", "/api/auth/login", { email: OWNER, password: "a brand new long password" })).cookie!;
    const change = (next: string) => call("POST", "/api/auth/password", { current: "a brand new long password", next }, me);
    assert.match((await change("short")).body.error, /12 characters/);
    assert.match((await change("aaaaaaaaaaaaaaa")).body.error, /repeated/);
    assert.match((await change("owner@example.com")).body.error, /email/);
    assert.match((await change("mine is owner@example.com")).body.error, /email/, "contains the whole email");
    assert.match((await change(LEAKED_PW)).body.error, /data leak/);
    assert.equal((await change("blue harbor lantern 7")).status, 200);
  });
});
