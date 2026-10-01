/**
 * Support requests from hotel staff (with an optional screenshot) reach the
 * Super Admin by email and in Super Admin → Support; hotels can attach a
 * screenshot to a Cash App / Venmo / Zelle payment for the Super Admin to check.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import type { MailMessage } from "../src/integrations/email.js";

const sent: MailMessage[] = [];
const mailer = { label: "test", send: async (msg: MailMessage) => { sent.push(msg); } };
const { call, owner } = await testHotel("2026-10-01", { platformMailer: mailer });
const ADMIN = { email: "support-admin@onedashboard.info", password: "super admin long password" };
// A real (tiny) PNG: signature + IHDR.
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex").toString("base64");
let admin = "";
let reqId = "";

describe("Support", () => {
  it("setup: Super Admin", async () => {
    assert.equal((await call("POST", "/api/setup/super-admin", { code: "SETUP123", displayName: "Admin", ...ADMIN })).status, 200);
    admin = (await call("POST", "/api/auth/login", ADMIN)).cookie!;
  });

  it("first name, last name, email and reason are required", async () => {
    const r = await call("POST", "/api/support", { firstName: "", lastName: "Doe", email: "not-an-email", reason: "hi" }, owner);
    assert.equal(r.status, 400);
  });

  it("sends a request with a screenshot: saved, emailed to the Super Admin", async () => {
    const r = await call("POST", "/api/support", { firstName: "Jane", lastName: "Doe", email: "Jane@Hotel.test", topic: "problem", reason: "The room rack won't load on the lobby PC.", page: "Room Rack", screenshot: { contentType: "image/png", dataBase64: PNG } }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    reqId = r.body.id;
    const m = sent.find((x) => x.subject.startsWith("Support: Something isn't working"));
    assert.ok(m, "emailed");
    assert.ok(m!.to.includes(ADMIN.email));
    assert.match(m!.html, /Jane<\/b>|Jane Doe/);
    const mine = (await call("GET", "/api/support/mine", undefined, owner)).body;
    assert.equal(mine[0].email, "jane@hotel.test");
    assert.equal(mine[0].hasScreenshot, true);
    assert.equal(mine[0].screenshot, undefined, "no image bytes in lists");
  });

  it("a file that only claims to be a picture is refused", async () => {
    const r = await call("POST", "/api/support", { firstName: "A", lastName: "B", email: "a@b.test", reason: "Something else here", screenshot: { contentType: "image/png", dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64") } }, owner);
    assert.equal(r.status, 400);
  });

  it("Super Admin sees it, opens the screenshot, and marks it answered", async () => {
    const list = (await call("GET", "/api/platform/support", undefined, admin)).body;
    assert.equal(list.open, 1);
    assert.equal(list.rows[0].hotelCode, "WELHAZ");
    const img = await call("GET", `/api/support/${reqId}/screenshot`, undefined, admin);
    assert.equal(img.status, 200);
    assert.equal((await call("GET", "/api/platform/support", undefined, owner)).status, 403);
    assert.equal((await call("PATCH", `/api/platform/support/${reqId}`, { status: "answered", adminNote: "Called her back" }, admin)).status, 200);
    assert.equal((await call("GET", "/api/support/mine", undefined, owner)).body[0].status, "answered");
  });
});

describe("Payment screenshot", () => {
  it("the hotel attaches a screenshot to its Venmo payment; Super Admin opens it", async () => {
    const r = await call("POST", "/api/billing/payments", { amountCents: 9900, method: "venmo", months: 1, reference: "VEN-1", screenshot: { contentType: "image/png", dataBase64: PNG } }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const list = (await call("GET", "/api/platform/payments?status=pending", undefined, admin)).body;
    const p = list.find((x: any) => x.id === r.body.id);
    assert.equal(p.hasProof, true);
    assert.equal(p.proofImage, undefined, "no image bytes in lists");
    assert.equal((await call("GET", `/api/platform/payments/${p.id}/proof`, undefined, admin)).status, 200);
    assert.equal((await call("GET", "/api/billing", undefined, owner)).body.payments[0].hasProof, true);
    assert.equal((await call("GET", `/api/billing/payments/${p.id}/proof`, undefined, owner)).status, 200);
    assert.ok(sent.some((m) => m.subject.startsWith("Payment reported") && /screenshot/i.test(m.html)));
  });
});

describe("Support conversation", () => {
  it("Super Admin opens the full request and replies; the hotel sees it, gets an email, and can answer back", async () => {
    const full = (await call("GET", `/api/support/${reqId}`, undefined, admin)).body;
    assert.equal(full.reason, "The room rack won't load on the lobby PC.");
    assert.equal(full.hotelCode, "WELHAZ");
    const before = sent.length;
    const r = await call("POST", `/api/support/${reqId}/messages`, { body: "Please restart the lobby PC and try again." }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(sent.slice(before).some((m) => m.to.includes("jane@hotel.test") && /restart the lobby PC/.test(m.html)), "hotel emailed");
    const mine = (await call("GET", `/api/support/${reqId}`, undefined, owner)).body;
    assert.equal(mine.status, "answered");
    assert.deepEqual(mine.messages.map((m: any) => [m.fromSupport, m.authorName]), [[true, "OnePMS support"]]);
    assert.equal((await call("POST", `/api/support/${reqId}/messages`, { body: "Restarted, works now. Thanks!" }, owner)).status, 200);
    const list = (await call("GET", "/api/platform/support?status=open", undefined, admin)).body;
    const row = list.rows.find((x: any) => x.id === reqId);
    assert.equal(row.status, "open", "a hotel reply reopens it");
    assert.equal(row.replies, 2);
    assert.ok(sent.some((m) => m.subject.startsWith("Support reply from Jane Doe")), "Super Admin emailed");
  });

  it("only the sender and Super Admins can read or reply; closed requests can't be reopened by a reply", async () => {
    const other = await call("GET", `/api/support/00000000-0000-4000-8000-000000000000`, undefined, admin);
    assert.equal(other.status, 404);
    assert.equal((await call("POST", `/api/support/${reqId}/messages`, { body: "" }, owner)).status, 400);
    await call("PATCH", `/api/platform/support/${reqId}`, { status: "closed" }, admin);
    assert.equal((await call("POST", `/api/support/${reqId}/messages`, { body: "one more thing" }, owner)).status, 409);
  });
});
