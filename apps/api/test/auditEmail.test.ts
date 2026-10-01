import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { emailIdle } from "../src/domain/reportMail.js";
import type { MailMessage, SmtpConfig } from "../src/integrations/email.js";

const BD = "2026-09-24";
const outbox: { cfg: SmtpConfig; msg: MailMessage }[] = [];
let failNext: Error | null = null;
const h = await testHotel(BD, {
  mail: {
    async send(cfg, msg) {
      if (failNext) { const e = failNext; failNext = null; throw e; }
      outbox.push({ cfg, msg });
      return { messageId: `fake-${outbox.length}` };
    },
  },
});
const { call, owner, pg } = h;

let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
});

const SETTINGS = {
  auditReportEnabled: true, auditReportRecipients: ["Owner@Example.com", "gm@example.com"],
  smtpHost: "smtp.example.com", smtpPort: 587, smtpSecure: false, smtpUser: "night@example.com", smtpPassword: "app-password-123",
  fromAddress: "night@example.com", fromName: "Welcome Suites",
};

describe("email settings", () => {
  it("can't switch the report on without a server and a recipient", async () => {
    assert.equal((await call("PUT", "/api/settings/email", { ...SETTINGS, smtpHost: null }, owner)).status, 400);
    assert.equal((await call("PUT", "/api/settings/email", { ...SETTINGS, auditReportRecipients: [] }, owner)).status, 400);
    assert.equal((await call("PUT", "/api/settings/email", { ...SETTINGS, auditReportRecipients: ["not-an-email"] }, owner)).status, 400);
  });

  it("Gmail needs the full address as username; app-password spaces are removed", async () => {
    const gmail = { ...SETTINGS, smtpHost: "smtp.gmail.com", smtpPort: 465, smtpSecure: true, fromAddress: "hotel@gmail.com" };
    const bad = await call("PUT", "/api/settings/email", { ...gmail, smtpUser: "welcomesuites" }, owner);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /full email address \(for example hotel@gmail\.com\)/);
    assert.equal((await call("PUT", "/api/settings/email", { ...gmail, smtpUser: "hotel@gmail.com", smtpPassword: "abcd efgh ijkl mnop" }, owner)).status, 200);
    const cfg = (await call("POST", "/api/settings/email/test", { to: ["me@example.com"] }, owner));
    assert.equal(cfg.status, 200, JSON.stringify(cfg.body));
    assert.equal(outbox.at(-1)!.cfg.password, "abcdefghijklmnop");
    assert.equal(outbox.at(-1)!.cfg.user, "hotel@gmail.com");
    outbox.length = 0;
  });

  it("saves; the password is encrypted and never sent back", async () => {
    assert.equal((await call("PUT", "/api/settings/email", SETTINGS, owner)).status, 200);
    const got = (await call("GET", "/api/settings/email", undefined, owner)).body;
    assert.equal(got.settings.passwordSaved, true);
    assert.equal(got.settings.smtpPasswordEnc, undefined);
    assert.deepEqual(got.settings.auditReportRecipients, ["owner@example.com", "gm@example.com"]);
    const raw = JSON.stringify((await pg.query(`select * from email_settings`)).rows);
    assert.ok(!raw.includes("app-password-123"), "password must be encrypted at rest");
    const audit = JSON.stringify((await pg.query(`select * from audit_log where action = 'settings.email_updated'`)).rows);
    assert.ok(!audit.includes("app-password-123"), "password must not be in the audit log");
  });

  it("leaving the password out keeps the saved one", async () => {
    const { smtpPassword: _, ...rest } = SETTINGS;
    assert.equal((await call("PUT", "/api/settings/email", rest, owner)).status, 200);
    assert.equal((await call("GET", "/api/settings/email", undefined, owner)).body.settings.passwordSaved, true);
  });
});

describe("report after Close day", () => {
  let folioId = "";
  it("a guest stays and pays $50 by Visa", async () => {
    const r = await call("POST", "/api/reservations", {
      guest: { firstName: "Ada", lastName: "Stone" }, arrivalDate: BD, departureDate: "2026-10-01", roomTypeId: types.QBSK,
      roomId: rooms["108"], adults: 1, children: 1, channel: "walk_in", checkInNow: true,
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    folioId = (await call("GET", `/api/reservations/${r.body.id}/folio`, undefined, owner)).body.folio.id;
    const pay = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: 5000, idempotencyKey: "pay-ada-1" }, owner);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
  });

  it("the report isn't ready before the day is closed", async () => {
    assert.equal((await call("GET", `/api/reports/night-audit?date=${BD}`, undefined, owner)).status, 409);
  });

  it("Close day emails the report to both addresses", async () => {
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.reportEmail, "sending");
    await emailIdle();
    assert.equal(outbox.length, 1);
    const { cfg, msg } = outbox[0]!;
    assert.equal(cfg.host, "smtp.example.com");
    assert.equal(cfg.password, "app-password-123");
    assert.deepEqual(msg.to, ["owner@example.com", "gm@example.com"]);
    assert.match(msg.subject, /Welcome Suites Hazelwood · Night audit 2026-09-24/);
    for (const part of ["Managers Report", "Period To Date", "Last Year YTD", "Forecast", "Department Audit Report", "Department Audit Recap", ">108<"]) {
      assert.ok(msg.html.includes(part), `email should include ${part}`);
    }
    assert.deepEqual(msg.attachments?.map((a) => a.filename), ["managers-report-2026-09-24.csv", "department-audit-2026-09-24.csv"]);
    const row = (await pg.query(`select status, attempts from outbound_emails where kind = 'night_audit_report'`)).rows[0];
    assert.deepEqual(row, { status: "sent", attempts: 1 });
  });

  it("the figures match the folio", async () => {
    const r = (await call("GET", `/api/reports/night-audit?date=${BD}`, undefined, owner)).body;
    const t = r.columns.today;
    assert.equal(t.revenue.roomNet, 7500);
    assert.equal(t.revenue.taxNet, 1668);
    assert.equal(t.stats.roomsSold, 1);
    assert.equal(t.payments.card, 5000);
    assert.equal(t.activity.arrivals, 1);
    assert.equal(t.activity.walkIns, 1);
    assert.equal(t.activity.adults, 1);
    assert.equal(t.activity.children, 1);
    assert.equal(t.stats.adrNet, 7500);
    assert.equal(t.stats.awrNet, 7500 * 7);
    // Year to date includes today; last year has nothing yet.
    assert.equal(r.columns.ytd.revenue.roomNet, 7500);
    assert.equal(r.columns.lyToday.revenue.roomNet, 0);

    const depts = r.departmentAudit.departments;
    const visa = depts.find((d: any) => d.name === "Visa");
    assert.equal(visa.type, "Credit");
    assert.equal(visa.totals.net, 5000);
    assert.equal(visa.lines[0].room, "108");
    const room = depts.find((d: any) => d.code === "RM");
    assert.equal(room.totals.net, 7500);
    // Guest ledger moved by charges minus payments.
    assert.equal(r.departmentAudit.totals.guestLedger, 7500 + 1668 - 5000);
    assert.equal(r.forecast.length, 7);
    assert.equal(r.forecast[0].roomsSold, 1);
  });

  it("shows on Night Audit and can be sent again", async () => {
    const na = (await call("GET", "/api/night-audit", undefined, owner)).body;
    assert.equal(na.history.find((x: any) => x.businessDate === BD).email.status, "sent");
    const again = await call("POST", `/api/night-audit/${BD}/email`, {}, owner);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(outbox.length, 2);
  });

  it("a failed send is recorded, explained and retried later", async () => {
    failNext = Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535, response: "535-5.7.8 Username and Password not accepted. For more information, go to 535 5.7.8  https://support.google.com/mail/?p=BadCredentials" });
    const r = await call("POST", `/api/night-audit/${BD}/email`, {}, owner);
    assert.equal(r.status, 502);
    assert.match(r.body.error, /Gmail refused the username or app password/);
    assert.match(r.body.error, /signed in as "night@example\.com", password 16 characters/);
    assert.match(r.body.error, /Gmail said: 535-5\.7\.8 Username and Password not accepted/);
    assert.ok(!r.body.error.includes("app-password-123"), "never show the password itself");
    const row = (await pg.query(`select status, last_error from outbound_emails where kind = 'night_audit_report'`)).rows[0];
    assert.equal(row.status, "failed");
  });

  it("print, CSV and HTML versions", async () => {
    const html = await call("GET", `/api/reports/night-audit?date=${BD}&format=html`, undefined, owner);
    assert.equal(html.status, 200);
    assert.match(String(html.body), /<h1[^>]*>Night Audit Report<\/h1>/);
    const csv = await call("GET", `/api/reports/night-audit?date=${BD}&format=csv-department`, undefined, owner);
    assert.match(String(csv.body), /Department,Type,Folio/);
  });

  it("test email goes to the address given", async () => {
    const r = await call("POST", "/api/settings/email/test", { to: ["me@example.com"] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(outbox.at(-1)!.msg.to, ["me@example.com"]);
    assert.match(outbox.at(-1)!.msg.subject, /^TEST/);
  });

  it("switched off: Close day sends nothing", async () => {
    const { smtpPassword: _, ...rest } = SETTINGS;
    await call("PUT", "/api/settings/email", { ...rest, auditReportEnabled: false }, owner);
    const before = outbox.length;
    // Check the guest out-and-in isn't needed: the in-house guest just stays another night.
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.reportEmail, "off");
    await emailIdle();
    assert.equal(outbox.length, before);
  });
});

describe("picking which reports go in the email", () => {
  const { smtpPassword: _, ...rest } = SETTINGS;
  it("offers the summary and every audit report; saves the pick with several addresses", async () => {
    const put = await call("PUT", "/api/settings/email", {
      ...rest, auditReportRecipients: ["a@example.com", "b@example.com", "c@example.com"],
      reports: { reports: ["tax", "tax-exempt"], attachPdf: true, attachCsv: true },
    }, owner);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const got = (await call("GET", "/api/settings/email", undefined, owner)).body;
    assert.deepEqual(got.reports, { reports: ["tax", "tax-exempt"], attachPdf: true, attachCsv: true });
    assert.equal(got.reportChoices.length, 21);
    assert.deepEqual(got.settings.auditReportRecipients, ["a@example.com", "b@example.com", "c@example.com"]);
  });

  it("sends only the picked reports, as PDF and classic-layout CSV, to every address", async () => {
    const before = outbox.length;
    const r = await call("POST", `/api/night-audit/${BD}/email`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(outbox.length, before + 1);
    const { msg } = outbox.at(-1)!;
    assert.deepEqual(msg.to, ["a@example.com", "b@example.com", "c@example.com"]);
    assert.deepEqual(msg.attachments?.map((a) => a.filename), [`tax-exempt-${BD}.csv`, `tax-exempt-${BD}.pdf`, `tax-${BD}.csv`, `tax-${BD}.pdf`], "in the Reports page order");
    const csv = String(msg.attachments![0]!.content);
    assert.match(csv, /^﻿HotelName,BusinessDateCaption,BusinessDateVal,PrintedCaption,PrintedValue/);
    assert.match(csv, /Welcome Suites Hazelwood,Business Date:,"Thursday, September 24, 2026",Printed Date:/);
    assert.equal((msg.attachments![1]!.content as Buffer).subarray(0, 4).toString(), "%PDF");
    assert.ok(!msg.html.includes("Department Audit Recap"), "summary wasn't picked");
    assert.ok(msg.html.includes("Tax Exempt"));
  });

  it("refuses unknown reports, or attachments with no format", async () => {
    assert.equal((await call("PUT", "/api/settings/email", { ...rest, reports: { reports: ["nope"], attachPdf: true, attachCsv: true } }, owner)).status, 400);
    assert.equal((await call("PUT", "/api/settings/email", { ...rest, reports: { reports: ["tax"], attachPdf: false, attachCsv: false } }, owner)).status, 400);
  });
});
