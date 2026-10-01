/**
 * Public website: Contact us / Privacy request messages are saved, emailed to
 * the Super Admin and shown in Super Admin → Website; business details are
 * edited there and shown on the site.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import type { MailMessage } from "../src/integrations/email.js";

const sent: MailMessage[] = [];
const mailer = { label: "test", send: async (msg: MailMessage) => { sent.push(msg); } };
const { call, owner } = await testHotel("2026-10-01", { platformMailer: mailer });
const ADMIN = { email: "site-admin@onedashboard.info", password: "super admin long password" };
let admin = "";

describe("Public website messages", () => {
  it("setup: Super Admin", async () => {
    assert.equal((await call("POST", "/api/setup/super-admin", { code: "SETUP123", displayName: "Admin", ...ADMIN })).status, 200);
    admin = (await call("POST", "/api/auth/login", ADMIN)).cookie!;
  });

  it("a contact message is saved, emailed, and listed for the Super Admin", async () => {
    const r = await call("POST", "/api/public/requests", { kind: "contact", topic: "sales", name: "Pat Lee", email: "Pat@Inn.test", hotelName: "Lee Inn", message: "Can we get a demo next week?", consent: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.reference, /^R-/);
    assert.ok(sent.some((m) => m.to.includes(ADMIN.email) && /Website message/.test(m.subject)), "emailed");
    const list = (await call("GET", "/api/platform/requests", undefined, admin)).body;
    assert.equal(list.open, 1);
    assert.equal(list.rows[0].email, "pat@inn.test");
    assert.equal(list.rows[0].ipAddress, undefined, "IP address not sent to the browser");
    assert.equal((await call("GET", "/api/platform/requests", undefined, owner)).status, 403, "hotel staff can't see it");
    assert.equal((await call("PATCH", `/api/platform/requests/${list.rows[0].id}`, { status: "done", adminNote: "Booked a demo" }, admin)).status, 200);
    assert.equal((await call("GET", "/api/platform/requests", undefined, admin)).body.open, 0);
  });

  it("a privacy request gets an answer-by date; consent is required; bots are ignored", async () => {
    assert.equal((await call("POST", "/api/public/requests", { kind: "privacy", topic: "delete", name: "A", email: "a@b.test", message: "Delete my data please" })).status, 400);
    const ok = await call("POST", "/api/public/requests", { kind: "privacy", topic: "delete", name: "A", email: "a@b.test", message: "Delete my data please", consent: true });
    assert.equal(ok.status, 200);
    const bot = await call("POST", "/api/public/requests", { kind: "contact", topic: "other", name: "Bot", email: "bot@x.test", message: "buy now buy now", consent: true, website: "http://spam" });
    assert.equal(bot.status, 200);
    const rows = (await call("GET", "/api/platform/requests", undefined, admin)).body.rows;
    assert.ok(rows.find((x: any) => x.kind === "privacy").dueAt, "has an answer-by date");
    assert.ok(!rows.some((x: any) => x.name === "Bot"), "bot message not saved");
  });

  it("business details are edited by the Super Admin and shown on the site", async () => {
    const cur = (await call("GET", "/api/platform/site", undefined, admin)).body;
    assert.equal((await call("PUT", "/api/platform/site", { ...cur, legalName: "OnePMS LLC", contactEmail: "hello@onepms.test" }, admin)).status, 200);
    const pub = (await call("GET", "/api/public/site")).body;
    assert.equal(pub.legalName, "OnePMS LLC");
    assert.equal((await call("PUT", "/api/platform/site", cur, owner)).status, 403);
  });
});
