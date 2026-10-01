import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const h = await testHotel(BD);
const { call, owner, app } = h;
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
let res105 = "";

const walkIn = async (room: string, departureDate: string, firstName = "Report") => {
  const r = await call("POST", "/api/reservations", {
    guest: { firstName, lastName: "Guest" }, arrivalDate: BD, departureDate, roomTypeId: types.QBSK, roomId: rooms[room],
    adults: 1, children: 0, channel: "walk_in", checkInNow: true,
  }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
  // Guest A: 2 nights in 105, pet fee $25, pays $50 by card, $100 deposit charged to card.
  res105 = await walkIn("105", "2026-10-03");
  const f = (await call("GET", `/api/reservations/${res105}/folio`, undefined, owner)).body.folio;
  await call("POST", `/api/folios/${f.id}/charges`, { code: "PET", amountCents: 2500, idempotencyKey: "rep-pet-1" }, owner);
  await call("POST", `/api/folios/${f.id}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: 5000, idempotencyKey: "rep-pay-1" }, owner);
  await call("POST", `/api/reservations/${res105}/deposit`, { method: "card", cardBrand: "MC", cardLast4: "5454", idempotencyKey: "rep-dep-1" }, owner);
  // Guest B: 3 nights in 106. Name tries to sneak a spreadsheet formula into CSV exports.
  await walkIn("106", "2026-10-04", "=HYPERLINK(\"http://x\")");
  assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
});

describe("manager's report", () => {
  it("closed day: 2 rooms at $75, taxes, fees and payments", async () => {
    const r = (await call("GET", `/api/reports/manager?date=${BD}`, undefined, owner)).body;
    assert.equal(r.dayClosed, true);
    assert.equal(r.rooms.available, 72);
    assert.equal(r.rooms.occupied, 2);
    assert.equal(r.today.roomRevenueCents, 15000);
    assert.equal(r.today.adrCents, 7500);
    assert.equal(r.today.occupancyPercent, 2.78);
    assert.equal(r.today.revparCents, 208);
    assert.equal(r.today.taxCents, 3336);
    assert.equal(r.today.feeCents, 2500);
    assert.equal(r.paymentsTotalCents, 15000); // $50 folio + $100 deposit
    assert.equal(r.movement.arrivals, 2);
    assert.equal(r.depositsHeldCents, 10000);
  });

  it("open day shows tonight's expected rooms", async () => {
    const r = (await call("GET", "/api/reports/manager", undefined, owner)).body;
    assert.equal(r.date, "2026-10-02");
    assert.equal(r.dayClosed, false);
    assert.equal(r.rooms.occupied, 2);
    assert.equal(r.monthToDate.roomNightsSold, 4);
  });

  it("downloads as CSV", async () => {
    const r = await app.inject({ method: "GET", url: `/api/reports/manager?date=${BD}&format=csv`, headers: { cookie: owner } });
    assert.match(String(r.headers["content-type"]), /text\/csv/);
    assert.match(String(r.headers["content-disposition"]), /manager-report-2026-10-01\.csv/);
    // classic layout: hotel, business date and printed date on every row; money as $150.00.
    assert.match(r.body, /^\uFEFFHotelName,BusinessDateCaption,BusinessDateVal,PrintedCaption,PrintedValue,ReportTitle/);
    assert.match(r.body, /Welcome Suites Hazelwood,Business Date:,"Thursday, October 1, 2026",Printed Date:,"[A-Za-z]+, [A-Za-z]+ \d+, \d{4} \d+:\d\d:\d\d [AP]M",Manager Report/);
    assert.match(r.body, /Room revenue,\$150\.00,\$150\.00/);
  });
});

describe("tax report", () => {
  it("per tax code for the day, totalling $33.36", async () => {
    const r = (await call("GET", `/api/reports/tax?from=${BD}&to=${BD}`, undefined, owner)).body;
    assert.deepEqual(r.rows.map((x: any) => [x.code, x.taxableCents, x.taxCents]), [
      ["24000", 15000, 1498], ["24500", 15000, 750], ["24510", 15000, 526], ["24600", 15000, 562],
    ]);
    assert.equal(r.totalTaxCents, 3336);
  });
});

describe("revenue, payments and ledger", () => {
  it("revenue by day with totals", async () => {
    const r = (await call("GET", `/api/reports/revenue?from=${BD}&to=2026-10-02`, undefined, owner)).body;
    assert.equal(r.rows.length, 2);
    assert.equal(r.rows[0].roomsSold, 2);
    assert.equal(r.totals.roomRevenueCents, 15000);
  });

  it("payments list includes the deposit and the card payment", async () => {
    const r = (await call("GET", `/api/reports/payments?from=${BD}&to=${BD}`, undefined, owner)).body;
    assert.equal(r.totalCents, 15000);
    assert.deepEqual(r.summary.map((x: any) => x.method).sort(), ["Mastercard", "Visa"]);
  });

  it("payments collected: totals per payment type and per folio, each as CSV", async () => {
    const r = (await call("GET", `/api/reports/payments?from=${BD}&to=${BD}`, undefined, owner)).body;
    for (const t of r.summary) {
      assert.equal(t.cents, t.collectedCents - t.refundedCents);
      assert.ok(t.count >= 1);
    }
    assert.equal(r.collectedCents - r.refundedCents, r.totalCents);
    assert.equal(r.byFolio.reduce((a: number, f: any) => a + f.cents, 0), r.totalCents, "folio totals add up");
    assert.ok(r.byFolio.every((f: any) => f.guest && Object.keys(f.types).length >= 1));
    assert.ok(r.rows.some((x: any) => x.folio && x.room), "payments show folio and room");
    const byType = await app.inject({ method: "GET", url: `/api/reports/payments?from=${BD}&to=${BD}&view=types&format=csv`, headers: { cookie: owner } });
    assert.match(byType.body, /Payment type/);
    assert.match(byType.body, /Visa/);
    const byFolio = await app.inject({ method: "GET", url: `/api/reports/payments?from=${BD}&to=${BD}&view=folios&format=csv`, headers: { cookie: owner } });
    assert.match(byFolio.body, /Paid with/);
  });

  it("a date range is at most 4 quarters", async () => {
    assert.equal((await call("GET", "/api/reports/payments?from=2026-01-01&to=2026-12-31", undefined, owner)).status, 200);
    const r = await call("GET", "/api/reports/payments?from=2025-10-01&to=2026-12-31", undefined, owner);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /4 quarters/);
  });

  it("guest ledger: open balances and deposits held", async () => {
    const r = (await call("GET", "/api/reports/ledger", undefined, owner)).body;
    const a = r.folios.find((f: any) => f.reservationId === res105);
    assert.equal(a.balanceCents, 9168 + 2500 - 5000);
    assert.equal(r.totalBalanceCents, 6668 + 9168);
    assert.equal(r.totalDepositsCents, 10000);
    assert.match(r.deposits[0].how, /Charged MC 5454/);
  });

  it("CSV exports can't smuggle spreadsheet formulas", async () => {
    const r = await app.inject({ method: "GET", url: "/api/reports/ledger?format=csv", headers: { cookie: owner } });
    assert.ok(r.body.includes(`"'=HYPERLINK(""http://x"") Guest"`), r.body);
    assert.ok(!/(^|,)"?=HYPERLINK/m.test(r.body));
  });

  it("financial reports need permission", async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const hk = roles.find((x: any) => x.name === "Housekeeping");
    await call("POST", "/api/users", { email: "hk2@example.com", displayName: "HK", roleId: hk.id, password: "housekeeping pass 2" }, owner);
    const c = (await call("POST", "/api/auth/login", { email: "hk2@example.com", password: "housekeeping pass 2" })).cookie!;
    assert.equal((await call("GET", `/api/reports/tax?from=${BD}&to=${BD}`, undefined, c)).status, 403);
    assert.equal((await call("GET", "/api/reports/manager", undefined, c)).status, 403);
  });
});
