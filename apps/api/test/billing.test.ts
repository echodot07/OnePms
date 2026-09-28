/**
 * Hotel subscriptions paid by cash / Cash App / Venmo / Zelle:
 * how-to-pay settings, hotel reports a payment, Super Admin confirms or
 * rejects (paid-through moves forward), renewal email 7 days before the end
 * to the hotel Owner and the Super Admin (once), expired → past due, optional
 * automatic suspension and reactivation on payment.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import type { MailMessage } from "../src/integrations/email.js";
import { periodEnd, renewalStart, runBillingReminders, todayIn } from "../src/domain/billing.js";

const sent: MailMessage[] = [];
const mailer = { label: "test", send: async (msg: MailMessage) => { sent.push(msg); } };
const { call, owner, pg, db } = await testHotel("2026-10-01", { platformMailer: mailer });
const ADMIN = { email: "billing-admin@onedashboard.info", password: "super admin long password" };
let admin: string;
let orgId: string;
let tz: string;
const to = (addr: string) => sent.filter((m) => m.to.includes(addr));

describe("Billing (cash / Cash App / Venmo / Zelle)", () => {
  it("setup: Super Admin, how-to-pay settings, hotel price", async () => {
    assert.equal((await call("POST", "/api/setup/super-admin", { code: "SETUP123", displayName: "Admin", ...ADMIN })).status, 200);
    admin = (await call("POST", "/api/auth/login", ADMIN)).cookie!;
    const [o] = (await pg.query(`select o.id, p.timezone from organizations o join properties p on p.organization_id = o.id where p.code = 'WELHAZ'`)).rows;
    orgId = o.id; tz = o.timezone;
    const set = await call("PUT", "/api/platform/billing/settings", { cashAppTag: "$OnePMS", venmoHandle: "@onepms", zelleContact: "pay@onedashboard.info", cashNote: "Hand to Dev in person", reminderDays: 7 }, admin);
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal((await call("PUT", "/api/platform/billing/settings", { venmoHandle: "@x" }, owner)).status, 403, "hotels can't change it");
    assert.equal((await call("PUT", `/api/platform/hotels/${orgId}`, { planPriceCents: 9900, billingStatus: "active", paidThrough: "2026-10-15" }, admin)).status, 200);
  });

  it("hotel sees what it owes and how to pay", async () => {
    const b = (await call("GET", "/api/billing", undefined, owner)).body;
    assert.equal(b.planPriceCents, 9900);
    assert.equal(b.paidThrough, "2026-10-15");
    assert.deepEqual(b.howToPay.map((x: any) => x.label), ["Cash App", "Venmo", "Zelle", "Cash"]);
  });

  it("renewal email 7 days before: to the Owner and the Super Admin, once", async () => {
    const before = sent.length;
    const now = new Date("2026-10-09T17:00:00Z"); // 6 days left
    const r = await runBillingReminders(db, { mailer, now });
    assert.deepEqual(r.map((x) => x.did), ["reminder (6 days left)"]);
    const owners = to("owner@example.com").slice(-1)[0]!;
    assert.match(owners.subject, /ends in 6 days/);
    assert.match(owners.text, /\$OnePMS/, "how to pay included");
    assert.match(owners.text, /\$99\.00/);
    assert.match(to(ADMIN.email).slice(-1)[0]!.subject, /Renewal due/);
    assert.equal(sent.length - before, 2);
    assert.deepEqual(await runBillingReminders(db, { mailer, now: new Date("2026-10-10T17:00:00Z") }), [], "sent once per period");
    assert.deepEqual(await runBillingReminders(db, { mailer, now: new Date("2026-10-05T17:00:00Z") }), [], "not before 7 days (already sent anyway)");
  });

  it("hotel reports a Venmo payment; the Super Admin is emailed; confirming moves paid-through forward", async () => {
    const r = await call("POST", "/api/billing/payments", { amountCents: 9900, method: "venmo", months: 1, reference: "VENMO-123" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "pending");
    assert.match(to(ADMIN.email).slice(-1)[0]!.subject, /Payment reported: .* \$99\.00 by Venmo/);
    const list = (await call("GET", "/api/platform/payments?status=pending", undefined, admin)).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].reportedBy, "owner@example.com");
    const c = await call("POST", `/api/platform/payments/${r.body.id}/confirm`, {}, admin);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const start = renewalStart("2026-10-15", todayIn(tz));
    assert.equal(c.body.periodFrom, start);
    assert.equal(c.body.periodTo, periodEnd(start, 1));
    const b = (await call("GET", "/api/billing", undefined, owner)).body;
    assert.equal(b.paidThrough, periodEnd(start, 1));
    assert.equal(b.billingStatus, "active");
    assert.match(to("owner@example.com").slice(-1)[0]!.subject, /Payment received/);
    assert.equal((await call("POST", `/api/platform/payments/${r.body.id}/confirm`, {}, admin)).status, 409, "can't confirm twice");
  });

  it("reject: hotel is told why; paid-through unchanged", async () => {
    const before = (await call("GET", "/api/billing", undefined, owner)).body.paidThrough;
    const r = await call("POST", "/api/billing/payments", { amountCents: 9900, method: "zelle", months: 1, reference: "nope" }, owner);
    assert.equal((await call("POST", `/api/platform/payments/${r.body.id}/reject`, { reason: "Not in the Zelle account" }, admin)).status, 200);
    assert.match(to("owner@example.com").slice(-1)[0]!.text, /Not in the Zelle account/);
    assert.equal((await call("GET", "/api/billing", undefined, owner)).body.paidThrough, before);
  });

  it("expired: past due + emails; auto-suspend when set; a recorded cash payment reactivates", async () => {
    await call("PUT", "/api/platform/billing/settings", { cashAppTag: "$OnePMS", venmoHandle: "@onepms", zelleContact: "pay@onedashboard.info", reminderDays: 7, suspendAfterDays: 2 }, admin);
    await pg.query(`update organizations set paid_through = '2026-11-01', renewal_notice_for = '2026-11-01' where id = $1`, [orgId]);
    const d1 = await runBillingReminders(db, { mailer, now: new Date("2026-11-02T17:00:00Z") });
    assert.deepEqual(d1.map((x) => x.did), ["expired"]);
    assert.match(to("owner@example.com").slice(-1)[0]!.subject, /has ended/);
    assert.equal((await pg.query(`select billing_status from organizations where id = $1`, [orgId])).rows[0].billing_status, "past_due");
    assert.deepEqual((await runBillingReminders(db, { mailer, now: new Date("2026-11-03T17:00:00Z") })).map((x) => x.did), [], "2 days grace");
    assert.deepEqual((await runBillingReminders(db, { mailer, now: new Date("2026-11-04T17:00:00Z") })).map((x) => x.did), ["suspended"]);
    assert.equal((await call("GET", "/api/billing", undefined, owner)).status, 401, "signed out when suspended");
    const refused = await call("POST", "/api/auth/login", { email: "owner@example.com", password: "correct horse battery" });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /subscription has ended/);
    const cash = await call("POST", `/api/platform/hotels/${orgId}/payments`, { amountCents: 29700, method: "cash", months: 3, note: "Paid at the front desk" }, admin);
    assert.equal(cash.status, 200, JSON.stringify(cash.body));
    assert.equal(cash.body.reactivated, true);
    const [o] = (await pg.query(`select status, billing_status, paid_through from organizations where id = $1`, [orgId])).rows;
    assert.equal(o.status, "active");
    assert.equal(o.billing_status, "active");
    assert.equal(o.paid_through, cash.body.periodTo);
  });

  it("hotel side: only people who can change hotel settings; payments validated", async () => {
    const login = await call("POST", "/api/auth/login", { email: "owner@example.com", password: "correct horse battery" });
    const o = login.cookie!;
    assert.equal((await call("POST", "/api/billing/payments", { amountCents: 0, method: "venmo", months: 1 }, o)).status, 400);
    assert.equal((await call("POST", "/api/billing/payments", { amountCents: 100, method: "paypal", months: 1 }, o)).status, 400);
    assert.equal((await call("GET", "/api/platform/payments", undefined, o)).status, 403, "hotels can't see other hotels' payments");
  });
});
