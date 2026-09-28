import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-09-24";
const { call, owner } = await testHotel(BD);

let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
const res: Record<string, string> = {};
const folio: Record<string, string> = {};

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  const all = (await call("GET", "/api/rooms", undefined, owner)).body;
  rooms = Object.fromEntries(all.filter((r: any) => r.roomTypeId === types.QBSK).slice(0, 3).map((r: any, i: number) => [["A", "B", "C"][i], r.id]));
});

const report = async (id: string, qs = `date=${BD}`) => {
  const r = await call("GET", `/api/reports/audit/${id}?${qs}`, undefined, owner);
  assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.body).slice(0, 300)}`);
  return r.body;
};
const section = (r: any, title: RegExp) => r.sections.find((x: any) => title.test(x.title ?? ""));

describe("a day at the hotel", () => {
  it("three walk-ins: one at a typed-in rate, one tax exempt; plus an upcoming arrival", async () => {
    for (const k of ["A", "B", "C"]) {
      const r = await call("POST", "/api/reservations", {
        guest: { firstName: k, lastName: `Guest${k}` }, arrivalDate: BD, departureDate: "2026-10-01", roomTypeId: types.QBSK, roomId: rooms[k],
        adults: 1, children: 0, channel: "walk_in", checkInNow: true,
      }, owner);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      res[k] = r.body.id;
      folio[k] = (await call("GET", `/api/reservations/${r.body.id}/folio`, undefined, owner)).body.folio.id;
    }
    const b = await call("POST", `/api/reservations/${res.B}/rate-periods`, { startDate: BD, endDate: "2026-09-27", amountCents: 6000 }, owner);
    assert.equal(b.status, 200, JSON.stringify(b.body));
    const c = await call("PATCH", `/api/reservations/${res.C}`, { taxExempt: true, taxExemptReason: "Government", taxExemptId: "GOV-1" }, owner);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    const up = await call("POST", "/api/reservations", { guest: { firstName: "Up", lastName: "Coming" }, arrivalDate: "2026-09-26", departureDate: "2026-09-28", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    assert.equal(up.status, 200, JSON.stringify(up.body));
  });

  it("A pays $50 by Visa, gets a $25 pet fee that is voided, and a card hold that is released", async () => {
    const pay = await call("POST", `/api/folios/${folio.A}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: 5000, idempotencyKey: "guest-a-pay-1" }, owner);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    assert.equal((await call("POST", `/api/folios/${folio.A}/charges`, { code: "PET", amountCents: 2500, idempotencyKey: "guest-a-pet-1" }, owner)).status, 200);
    const pet = (await call("GET", `/api/reservations/${res.A}/folio`, undefined, owner)).body.entries.find((e: any) => e.transactionCode === "PET");
    const v = await call("POST", `/api/folio-entries/${pet.id}/reverse`, { reason: "Posted by mistake" }, owner);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    const hold = await call("POST", `/api/folios/${folio.A}/authorize`, { amountCents: 10000, idempotencyKey: "guest-a-hold-1", cardBrand: "MC", cardLast4: "5454" }, owner);
    assert.equal(hold.status, 200, JSON.stringify(hold.body));
    const holdId = hold.body.paymentId;
    const rel = await call("POST", `/api/payments/${holdId}/void`, { reason: "Guest paid another way", idempotencyKey: "guest-a-hold-void" }, owner);
    assert.equal(rel.status, 200, JSON.stringify(rel.body));
  });

  it("the day closes", async () => {
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });
});

describe("night audit reports", () => {
  it("lists all 20, in Jonas order", async () => {
    const list = (await call("GET", "/api/reports/audit", undefined, owner)).body;
    assert.equal(list.length, 20);
    assert.equal(list[0].title, "Daily Activity");
    assert.equal(list.at(-1).title, "Open Authorization Report");
  });

  it("Daily Activity", async () => {
    const r = await report("daily-activity");
    assert.equal(section(r, /^Arrivals/).rows.length, 3);
    assert.ok(section(r, /^New reservations/).rows.some((x: any) => x.guest === "Coming, Up"));
  });

  it("Department Audit and Department Audit with Tax", async () => {
    const d = await report("department-audit");
    const recap = section(d, /^Recap/);
    assert.equal(recap.rows.find((x: any) => x.code === "RM").net, 7500 + 6000 + 7500);
    const t = await report("department-audit-tax");
    const rows = t.sections[0].rows;
    assert.equal(rows.length, 3);
    assert.equal(rows.find((x: any) => x.guest === "GuestC, C").tax_total, 0, "tax exempt guest pays no tax");
    assert.equal(rows.find((x: any) => x.guest === "GuestA, A").tax_total, 1668);
  });

  it("Transaction Totals shows the voided pet fee", async () => {
    const r = await report("transaction-totals", `from=${BD}&to=${BD}`);
    const pet = section(r, /^Charges/).rows.find((x: any) => x.code === "PET");
    assert.deepEqual({ gross: pet.gross, void: pet.void, net: pet.net }, { gross: 2500, void: -2500, net: 0 });
  });

  it("Ledger balances add up", async () => {
    const r = await report("ledger-balance");
    const g = section(r, /^Summary/).rows.find((x: any) => x.ledger === "Guest ledger");
    assert.equal(g.open + g.charges + g.payments + g.deposits + g.other, g.close);
    assert.equal(section(r, /^Guest ledger detail/).totals.balance, g.close);
  });

  it("Deposits due lists the upcoming arrival", async () => {
    const r = await report("deposits");
    const due = section(r, /^Due/).rows;
    assert.equal(due.length, 1);
    assert.equal(due[0].due, 10000);
  });

  it("Room Rate Audit and Variance catch the typed-in rate", async () => {
    const a = await report("room-rate-audit");
    assert.equal(a.sections[0].rows.length, 3);
    const v = await report("room-rate-variance");
    assert.equal(v.sections[0].rows.length, 1);
    assert.equal(v.sections[0].rows[0].variance, -1500);
    assert.equal(v.sections[0].rows[0].override, true);
  });

  it("Tax Exempt shows the tax not charged", async () => {
    const r = await report("tax-exempt", `from=${BD}&to=${BD}`);
    const rows = r.sections[0].rows;
    assert.match(rows[0].reason, /Manager: Government/);
    assert.ok(rows.length > 1, "one line per tax code, like Jonas");
    assert.equal(rows.reduce((a: number, x: any) => a + x.exempt, 0), 1668);
    assert.equal(r.sections[0].totals.exempt, 1668);
    assert.equal(r.sections[1].title, "Tax Code Summary");
    assert.equal(r.sections[1].totals.exempt, 1668);
  });

  it("Managers Report and Tax Report", async () => {
    const m = await report("managers");
    assert.equal(section(m, /^Revenue/).rows[0].today, "$210.00");
    const t = await report("tax", `from=${BD}&to=${BD}`);
    assert.equal(t.sections[0].totals.tax, 1668 + 1334, "A at $75 plus B at $60; C is exempt");
  });

  it("Credit Limit Exception, Balance/Payment and Expiring Rates", async () => {
    const c = await report("credit-limit", "limit=50");
    assert.equal(c.sections[0].rows.length, 2, "B and C owe more than $50; A paid $50");
    const b = await report("balance-payment");
    assert.equal(section(b, /^Balance due/).rows.length, 3);
    const e = await report("expiring-rates", "days=7");
    assert.ok(e.sections[0].rows.some((x: any) => x.guest === "GuestB, B" && x.what === "Rate changes"), "B's typed-in rate ends after 9/27");
  });

  it("Voided Transactions and System Overrides", async () => {
    const v = await report("voided");
    assert.match(section(v, /^Folio voids/).rows[0].reason, /Posted by mistake/);
    const o = await report("system-overrides");
    const whats = o.sections[0].rows.map((x: any) => x.what);
    for (const w of ["Rates changed on a reservation", "Tax exempt changed", "Folio charge voided", "Payment voided"]) assert.ok(whats.includes(w), `missing ${w}: ${whats}`);
  });

  it("Card capture, auth release and open authorizations", async () => {
    const c = await report("cc-capture");
    assert.equal(section(c, /^By card brand/).rows.find((x: any) => x.brand === "VISA").amount, 5000);
    const rel = await report("auth-release");
    assert.equal(rel.sections[0].rows.length, 1);
    assert.equal(rel.sections[0].rows[0].amount, 10000);
    const open = await report("open-auth");
    assert.equal(open.sections[0].rows.length, 0);
    const nh = await report("no-host");
    assert.equal(nh.sections[0].rows.length, 0);
  });

  it("every report prints and exports", async () => {
    const list = (await call("GET", "/api/reports/audit", undefined, owner)).body;
    for (const r of list) {
      const qs = r.period === "range" ? `from=${BD}&to=${BD}` : `date=${BD}`;
      const csv = await call("GET", `/api/reports/audit/${r.id}?${qs}&format=csv`, undefined, owner);
      assert.equal(csv.status, 200, `${r.id} csv`);
      assert.ok(String(csv.body).includes(r.title), `${r.id} csv title`);
      const html = await call("GET", `/api/reports/audit/${r.id}?${qs}&format=html`, undefined, owner);
      assert.equal(html.status, 200, `${r.id} html`);
      assert.match(String(html.body), new RegExp(`<h1>${r.title.replace(/[/()]/g, ".")}</h1>`));
    }
  });
});
