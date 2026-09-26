import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);

describe("payment calculator: nights × the guest's rate + tax", () => {
  let id = "";
  before(async () => {
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    const r = await call("POST", "/api/reservations", {
      guest: { firstName: "Calc", lastName: "Guest" }, arrivalDate: BD, departureDate: "2026-10-04", roomTypeId: types.QBSK, roomId: rooms["110"],
      adults: 1, children: 0, channel: "walk_in", checkInNow: true, rateOverrideCents: 5000,
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.id;
  });
  const calc = async (nights: number) => {
    const r = await call("GET", `/api/reservations/${id}/pay-calc?nights=${nights}`, undefined, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };

  it("$50 × 7 + tax, even past the departure date", async () => {
    const c = await calc(7);
    assert.equal(c.nights.length, 7);
    assert.ok(c.nights.every((x: any) => x.rateCents === 5000), "the custom $50 rate, also after departure");
    assert.equal(c.nights.reduce((a: number, x: any) => a + x.rateCents, 0), 35000);
    assert.equal(c.nights[0].taxCents, 499 + 250 + 188 + 175);
    assert.equal(c.nights.filter((x: any) => x.afterDeparture).length, 4, "Oct 4–7 are after the Oct 4 departure");
    assert.equal(c.balanceCents, 0);
  });

  it("tax-exempt guest (past night 30): just $50 × 7", async () => {
    await pg.query(`update reservations set arrival_date = '2026-08-01' where id = $1`, [id]);
    const c = await calc(7);
    assert.ok(c.nights.every((x: any) => x.exempt && x.taxCents === 0));
    assert.equal(c.nights.reduce((a: number, x: any) => a + x.rateCents + x.taxCents, 0), 35000);
  });

  it("skips nights already charged", async () => {
    await pg.query(`update reservations set arrival_date = $2 where id = $1`, [id, BD]);
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    const c = await calc(2);
    assert.equal(c.nights[0].date, "2026-10-02");
    assert.equal(c.balanceCents, 5000 + 1112);
  });
});
