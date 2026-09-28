import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
const NIGHT = 5000 + 499 + 250 + 188 + 175; // $50 custom rate + tax

describe("payment calculator: check-in to departure, never past it", () => {
  let id = "";
  let folioId = "";
  before(async () => {
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    const r = await call("POST", "/api/reservations", {
      guest: { firstName: "Calc", lastName: "Guest" }, arrivalDate: BD, departureDate: "2026-10-04", roomTypeId: types.QBSK, roomId: rooms["110"],
      adults: 1, children: 0, channel: "walk_in", checkInNow: true, rateOverrideCents: 5000,
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.id;
    folioId = (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body.folio.id;
  });
  const calc = async (q = "") => {
    const r = await call("GET", `/api/reservations/${id}/pay-calc${q}`, undefined, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const stayNights = (c: any) => c.nights.filter((x: any) => !x.beforeFrom);

  it("new stay: from the check-in date to the departure date", async () => {
    const c = await calc();
    assert.equal(c.from, BD);
    assert.equal(c.to, "2026-10-04");
    assert.equal(c.extending, false);
    assert.deepEqual(c.nights.map((x: any) => x.date), ["2026-10-01", "2026-10-02", "2026-10-03"]);
    assert.ok(c.nights.every((x: any) => x.rateCents === 5000 && x.taxCents === NIGHT - 5000));
    assert.equal(c.balanceCents, 0);
  });

  it("can stop earlier, but never after departure", async () => {
    assert.equal((await calc("?to=2026-10-03")).nights.length, 2);
    const past = await call("GET", `/api/reservations/${id}/pay-calc?to=2026-10-05`, undefined, owner);
    assert.equal(past.status, 400);
    assert.match(past.body.error, /can't be after the departure date/);
    assert.equal((await calc("?nights=7")).nights.length, 3, "asking for 7 nights still stops at departure");
  });

  it("paying from the calculator sets next payment due; past departure is refused", async () => {
    const card = { method: "card", cardBrand: "VISA", cardLast4: "4242" };
    const bad = await call("POST", `/api/folios/${folioId}/payments`, { ...card, amountCents: 3 * NIGHT, paysThrough: "2026-10-05", idempotencyKey: "calc-bad-001" }, owner);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /can't be after the departure date/);
    const ok = await call("POST", `/api/folios/${folioId}/payments`, { ...card, amountCents: 3 * NIGHT, paysThrough: "2026-10-04", idempotencyKey: "calc-pay-001" }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await call("GET", `/api/reservations/${id}`, undefined, owner)).body.reservation.nextPaymentDue, "2026-10-04");
  });

  it("extension: from the old departure (paid through) to the new next payment due", async () => {
    const ext = await call("POST", `/api/reservations/${id}/change-dates`, { arrivalDate: BD, departureDate: "2026-10-11" }, owner);
    assert.equal(ext.status, 200, JSON.stringify(ext.body));
    const c = await calc("?to=2026-10-08");
    assert.equal(c.extending, true);
    assert.equal(c.from, "2026-10-04");
    assert.deepEqual(stayNights(c).map((x: any) => x.date), ["2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07"]);
    // Oct 1–3 were prepaid: the credit on the folio exactly covers them, so nothing more is owed before Oct 4.
    const before = c.nights.filter((x: any) => x.beforeFrom).reduce((a: number, x: any) => a + x.rateCents + x.taxCents, 0);
    assert.equal(c.balanceCents + before, 0);
    assert.equal((await calc()).to, "2026-10-11", "defaults to the new departure");
  });

  it("next payment due can't be set after departure; a shorter stay pulls it back", async () => {
    const bad = await call("PATCH", `/api/reservations/${id}`, { nextPaymentDue: "2026-10-12" }, owner);
    assert.equal(bad.status, 400);
    assert.equal((await call("PATCH", `/api/reservations/${id}`, { nextPaymentDue: "2026-10-11" }, owner)).status, 200);
    assert.equal((await call("POST", `/api/reservations/${id}/change-dates`, { arrivalDate: BD, departureDate: "2026-10-09" }, owner)).status, 200);
    assert.equal((await call("GET", `/api/reservations/${id}`, undefined, owner)).body.reservation.nextPaymentDue, "2026-10-09");
    await call("PATCH", `/api/reservations/${id}`, { nextPaymentDue: "2026-10-04" }, owner);
  });

  it("tax-exempt guest (past night 30): just the rate", async () => {
    await pg.query(`update reservations set arrival_date = '2026-08-01' where id = $1`, [id]);
    const c = await calc("?from=2026-10-01&to=2026-10-08");
    assert.ok(c.nights.every((x: any) => x.exempt && x.taxCents === 0));
    await pg.query(`update reservations set arrival_date = $2 where id = $1`, [id, BD]);
  });

  it("skips nights already charged", async () => {
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    const c = await calc("?from=2026-10-02&to=2026-10-04");
    assert.equal(c.nights[0].date, "2026-10-02");
    assert.equal(c.balanceCents, NIGHT - 3 * NIGHT, "night 1 posted against the 3-night prepayment");
  });
});
