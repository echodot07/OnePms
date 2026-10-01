/**
 * OnePMS as a service: Super Admin, access codes, hotel sign-up (one hotel
 * per account), mandatory email sign-in code, suspension, access-code
 * revocation, Super Admin password reset, and hotels kept apart.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OWNER_PW, testHotel } from "./helpers.js";
import type { MailMessage } from "../src/integrations/email.js";
import { resendMailer, sendLoginCode } from "../src/loginCode.js";

const sent: MailMessage[] = [];
const { call, owner, pg } = await testHotel("2026-10-01", {
  emailLoginCode: true, platformMailer: { label: "test", send: async (msg) => { sent.push(msg); } },
});
const lastCode = (to: string) => { const m = [...sent].reverse().find((x) => x.to.includes(to)); return m?.subject.match(/^(\d{6})/)?.[1] ?? ""; };

/** Password + emailed code → session cookie. */
async function signIn(email: string, password: string) {
  const r = await call("POST", "/api/auth/login", { email, password });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.mfaRequired, true);
  assert.equal(r.body.method, "email");
  assert.equal(r.cookie, undefined, "no session before the email code");
  const v = await call("POST", "/api/auth/mfa/verify", { challenge: r.body.challenge, code: lastCode(email) });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  return v.cookie!;
}

const ADMIN = { email: "admin@onedashboard.info", password: "platform operator passphrase" };
let admin: string;
let code: string;
let codeId: string;
let hotelB: string;

describe("OnePMS platform", () => {
  it("Super Admin is created once with the setup code", async () => {
    assert.equal((await call("GET", "/api/setup/status")).body.needsSuperAdmin, true);
    assert.equal((await call("POST", "/api/setup/super-admin", { code: "WRONG", displayName: "Admin", ...ADMIN })).status, 403);
    const r = await call("POST", "/api/setup/super-admin", { code: "SETUP123", displayName: "Admin", ...ADMIN });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call("POST", "/api/setup/super-admin", { code: "SETUP123", displayName: "Again", email: "x@example.com", password: ADMIN.password })).status, 409);
  });

  it("sign-in always needs the emailed code; wrong code refused; resend is rate limited", async () => {
    const r = await call("POST", "/api/auth/login", { email: ADMIN.email, password: ADMIN.password });
    assert.equal(r.body.method, "email");
    assert.match(r.body.sentTo, /^a•+@onedashboard\.info$/);
    assert.equal(sent.at(-1)!.to[0], ADMIN.email);
    const bad = await call("POST", "/api/auth/mfa/verify", { challenge: r.body.challenge, code: "000000" === lastCode(ADMIN.email) ? "111111" : "000000" });
    assert.equal(bad.status, 401);
    assert.equal((await call("POST", "/api/auth/mfa/resend", { challenge: r.body.challenge })).status, 429, "30 s between codes");
    const ok = await call("POST", "/api/auth/mfa/verify", { challenge: r.body.challenge, code: lastCode(ADMIN.email) });
    assert.equal(ok.status, 200);
    admin = ok.cookie!;
    const me = (await call("GET", "/api/me", undefined, admin)).body;
    assert.equal(me.superAdmin, true);
  });

  it("the code is never stored or logged in plain text", async () => {
    const c = lastCode(ADMIN.email);
    const text = JSON.stringify((await pg.query("select * from audit_log")).rows) + JSON.stringify((await pg.query("select * from sessions")).rows);
    assert.ok(!text.includes(c));
  });

  it("without a mail server on a real server, sign-in stops with a clear message", async () => {
    await assert.rejects(sendLoginCode("ch-x", "a@b.com", "A", { mailer: null, devPrint: false, log: () => {} }), /isn't set up/);
  });

  it("Resend: POST /emails with the API key as Bearer, from the verified subdomain; errors never show the key", async () => {
    const calls: { url: string; init: any }[] = [];
    const ok = resendMailer("re_TESTKEY123456", "OnePMS <no-reply@mail.onedashboard.info>", async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, text: async () => '{"id":"abc"}' }; });
    await ok.send({ to: ["pat@hotel.example"], subject: "123456 is your OnePMS sign-in code", html: "<p>x</p>", text: "x" }, "login-1");
    assert.equal(calls[0]!.url, "https://api.resend.com/emails");
    assert.equal(calls[0]!.init.headers.authorization, "Bearer re_TESTKEY123456");
    assert.equal(calls[0]!.init.headers["Idempotency-Key"], "login-1");
    const body = JSON.parse(calls[0]!.init.body);
    assert.deepEqual([body.from, body.to, body.subject], ["OnePMS <no-reply@mail.onedashboard.info>", ["pat@hotel.example"], "123456 is your OnePMS sign-in code"]);
    const bad = resendMailer("re_TESTKEY123456", "x@mail.onedashboard.info", async () => ({ ok: false, status: 403, text: async () => '{"name":"validation_error","message":"The mail.onedashboard.info domain is not verified (re_TESTKEY123456)"}' }));
    await assert.rejects(bad.send({ to: ["a@b.com"], subject: "s", html: "h", text: "t" }), (e: any) => /HTTP 403: The mail\.onedashboard\.info domain is not verified/.test(e.message) && !e.message.includes("re_TESTKEY123456"));
  });

  it("a failed Resend send stops sign-in with a clear message (no session)", async () => {
    const { call: c2 } = await testHotel("2026-10-01", { emailLoginCode: true, platformMailer: { label: "down", send: async () => { throw new Error("Resend refused the email (HTTP 500)"); } } });
    const r = await c2("POST", "/api/auth/login", { email: "owner@example.com", password: OWNER_PW });
    assert.equal(r.status, 502);
    assert.match(r.body.error, /couldn't be sent/);
    assert.equal(r.cookie, undefined);
  });

  it("Super Admin can't open a hotel; hotel staff can't open the Super Admin area", async () => {
    assert.equal((await call("GET", "/api/reservations", undefined, admin)).status, 403);
    assert.equal((await call("GET", "/api/platform/hotels", undefined, owner)).status, 403);
    assert.equal((await call("GET", "/api/platform/hotels")).status, 401);
  });

  it("access code: shown once, stored hashed", async () => {
    const r = await call("POST", "/api/platform/access-codes", { label: "Budget Inn Dallas", planPriceCents: 19900, expiresDays: 14 }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    code = r.body.code;
    codeId = r.body.id;
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const list = (await call("GET", "/api/platform/access-codes", undefined, admin)).body;
    assert.ok(!JSON.stringify(list).includes(code.replace(/-/g, "")) && !JSON.stringify(list).includes(code));
    assert.ok(!JSON.stringify((await pg.query("select * from platform_access_codes")).rows).includes(code.replace(/-/g, "")));
  });

  it("sign-up needs a valid code; the code works once; one hotel per account", async () => {
    const form = { acceptTerms: true, hotelName: "Budget Inn Dallas", timezone: "America/Chicago", city: "Dallas", region: "TX", displayName: "Pat Owner", email: "pat@budgetinn.example", password: "budget inn long password" };
    assert.equal((await call("POST", "/api/signup", { ...form, accessCode: "AAAA-BBBB-CCCC-DDDD" })).status, 403);
    const accessCode = code.toLowerCase().replace(/-/g, " ");
    assert.equal((await call("POST", "/api/signup", { ...form, accessCode })).status, 400, "needs the emailed code");
    const sentCode = await call("POST", "/api/signup/email-code", { accessCode, email: form.email, displayName: form.displayName });
    assert.equal(sentCode.status, 200, JSON.stringify(sentCode.body));
    assert.match(sent.at(-1)!.subject, /confirms your email for OnePMS$/);
    assert.equal((await call("POST", "/api/signup", { ...form, accessCode, emailCode: "000000" === lastCode(form.email) ? "111111" : "000000" })).status, 400, "wrong code");
    assert.equal((await call("POST", "/api/signup/email-code", { accessCode: "AAAA-BBBB-CCCC-DDDD", email: "stranger@example.com", displayName: "X" })).status, 403, "no email without a valid access code");
    const r = await call("POST", "/api/signup", { ...form, accessCode, emailCode: lastCode(form.email) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call("POST", "/api/signup", { ...form, email: "second@budgetinn.example", accessCode: code })).status, 403, "used once");
    const [org] = (await pg.query("select o.id, o.plan_price_cents, o.billing_status from organizations o join properties p on p.organization_id = o.id where p.name = 'Budget Inn Dallas'")).rows;
    assert.equal(Number(org.plan_price_cents), 19900);
    assert.equal(org.billing_status, "trial");
    await assert.rejects(pg.query("insert into properties (organization_id, code, name, timezone) values ($1, 'SECOND', 'Second hotel', 'America/Chicago')", [org.id]), "one property per account");
    hotelB = await signIn(form.email, form.password);
    const me = (await call("GET", "/api/me", undefined, hotelB)).body;
    assert.equal(me.property.name, "Budget Inn Dallas");
    assert.equal(me.role, "Owner");
  });

  it("an email-locked or expired code is refused", async () => {
    const locked = (await call("POST", "/api/platform/access-codes", { label: "Locked", email: "only@hotel.example" }, admin)).body;
    const form = { acceptTerms: true, hotelName: "Other Hotel", timezone: "America/Chicago", displayName: "X", email: "someone@else.example", password: "another long password" };
    assert.equal((await call("POST", "/api/signup", { ...form, accessCode: locked.code })).status, 403);
    const exp = (await call("POST", "/api/platform/access-codes", { label: "Expired" }, admin)).body;
    await pg.query("update platform_access_codes set expires_at = now() - interval '1 day' where id = $1", [exp.id]);
    assert.equal((await call("POST", "/api/signup", { ...form, accessCode: exp.code })).status, 403);
  });

  it("hotels are kept apart: new hotel starts empty and can't see the other hotel", async () => {
    const types = (await call("GET", "/api/room-types", undefined, owner)).body;
    const r = await call("POST", "/api/reservations", { guest: { firstName: "Only", lastName: "InHotelA" }, arrivalDate: "2026-10-01", departureDate: "2026-10-02", roomTypeId: types[0].id, adults: 1, children: 0, channel: "walk_in" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call("GET", `/api/reservations/${r.body.id}`, undefined, hotelB)).status, 404);
    assert.equal((await call("GET", "/api/room-types", undefined, hotelB)).body.length, 0, "a new hotel enters its own rooms");
    const guests = (await call("GET", "/api/guests?q=InHotelA", undefined, hotelB)).body;
    assert.ok(!JSON.stringify(guests).includes("InHotelA"));
  });

  it("Shift4 sandbox keys are per hotel", async () => {
    assert.equal((await call("PUT", "/api/shift4/sandbox/keys", { secretKey: "sk_test_HOTELAKEY00000001" }, owner)).status, 200);
    assert.equal((await call("GET", "/api/shift4/sandbox", undefined, owner)).body.secretKey.configured, true);
    assert.equal((await call("GET", "/api/shift4/sandbox", undefined, hotelB)).body.secretKey.configured, false);
  });

  it("Super Admin sees the hotel, edits billing, and can suspend it (all sessions end)", async () => {
    const list = (await call("GET", "/api/platform/hotels", undefined, admin)).body;
    const b = list.hotels.find((h: any) => h.name === "Budget Inn Dallas");
    assert.equal(b.owner, "pat@budgetinn.example");
    const upd = await call("PUT", `/api/platform/hotels/${b.id}`, { billingStatus: "active", paidThrough: "2026-11-01", planPriceCents: 24900 }, admin);
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    assert.equal((await call("POST", `/api/platform/hotels/${b.id}/suspend`, { reason: "Unpaid" }, admin)).status, 200);
    assert.equal((await call("GET", "/api/me", undefined, hotelB)).status, 401, "session ended");
    const login = await call("POST", "/api/auth/login", { email: "pat@budgetinn.example", password: "budget inn long password" });
    assert.equal(login.status, 403);
    assert.match(login.body.error, /suspended/);
    assert.equal((await call("POST", `/api/platform/hotels/${b.id}/reactivate`, {}, admin)).status, 200);
    hotelB = await signIn("pat@budgetinn.example", "budget inn long password");
  });

  it("password reset: temporary password shown once; must choose a new one before anything else", async () => {
    const detail = (await call("GET", `/api/platform/hotels/${(await call("GET", "/api/platform/hotels", undefined, admin)).body.hotels.find((h: any) => h.name === "Budget Inn Dallas").id}`, undefined, admin)).body;
    const pat = detail.users.find((u: any) => u.email === "pat@budgetinn.example");
    const r = await call("POST", `/api/platform/users/${pat.id}/reset-password`, {}, admin);
    assert.match(r.body.temporaryPassword, /^Temp-/);
    assert.equal((await call("GET", "/api/me", undefined, hotelB)).status, 401, "signed out everywhere");
    assert.equal((await call("POST", "/api/auth/login", { email: pat.email, password: "budget inn long password" })).status, 401, "old password gone");
    const s = await signIn(pat.email, r.body.temporaryPassword);
    assert.equal((await call("GET", "/api/me", undefined, s)).body.mustChangePassword, true);
    assert.equal((await call("GET", "/api/reservations", undefined, s)).status, 403);
    assert.equal((await call("POST", "/api/auth/password", { current: r.body.temporaryPassword, next: "a brand new long password" }, s)).status, 200);
    assert.equal((await call("GET", "/api/reservations", undefined, s)).status, 200);
    hotelB = s;
  });

  it("revoking a used access code suspends that hotel", async () => {
    const r = await call("POST", `/api/platform/access-codes/${codeId}/revoke`, { reason: "Contract ended" }, admin);
    assert.equal(r.body.suspended, true);
    assert.equal((await call("GET", "/api/me", undefined, hotelB)).status, 401);
    const [o] = (await pg.query("select o.status, o.suspend_reason from organizations o join platform_access_codes c on c.organization_id = o.id where c.id = $1", [codeId])).rows;
    assert.equal(o.status, "suspended");
    assert.match(o.suspend_reason, /Contract ended/);
  });

  it("every Super Admin action is in the history", async () => {
    const acts = (await call("GET", "/api/platform/activity", undefined, admin)).body.map((a: any) => a.action);
    for (const a of ["platform.access_code_created", "platform.hotel_suspended", "platform.hotel_reactivated", "platform.user_password_reset", "platform.access_code_revoked"]) assert.ok(acts.includes(a), a);
    void OWNER_PW;
  });
});
