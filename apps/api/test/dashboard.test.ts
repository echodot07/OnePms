import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
let keyN = 0;
const key = () => `dash-key-${++keyN}-${Date.now()}`;
const card = { method: "card", cardBrand: "VISA", cardLast4: "4242" };
const dash = async (date?: string) => {
  const r = await call("GET", `/api/dashboard${date ? `?date=${date}` : ""}`, undefined, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const book = async (last: string, room: string, arrivalDate: string, departureDate: string, checkInNow: boolean) => {
  const r = await call("POST", "/api/reservations", {
    guest: { firstName: "Dash", lastName: last }, arrivalDate, departureDate, roomTypeId: types.QBSK, roomId: rooms[room],
    adults: 1, children: 0, channel: checkInNow ? "walk_in" : "phone", checkInNow,
  }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};

describe("dashboard", () => {
  const ids: Record<string, string> = {};
  before(async () => {
    types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    ids.a = await book("Alpha", "105", BD, "2026-10-02", true);
    ids.b = await book("Bravo", "106", BD, "2026-10-03", false);
    ids.c = await book("Charlie", "107", BD, "2026-10-03", true);
  });

  it("shows today's arrivals, occupancy and revenue", async () => {
    const d = await dash();
    assert.equal(d.date, BD);
    assert.deepEqual(d.arrivals.map((x: any) => x.lastName), ["Bravo"]);
    assert.equal(d.arrivals[0].roomNumber, "106");
    assert.equal(d.tiles.arrivals.done, 2, "Alpha and Charlie already checked in");
    assert.equal(d.departures.length, 0);
    assert.equal(d.tiles.occupancy.sold, 3);
    assert.equal(d.tiles.occupancy.available, 72);
    assert.equal(d.tiles.occupancy.leftToSell, 69);
    assert.equal(d.tiles.revenue.projectedCents, 3 * 7500);
    assert.equal(d.tiles.revenue.adrCents, 7500);
    assert.equal(d.tiles.revenue.barCents, 7500);
  });

  it("next day: the departure shows exactly what check-out will ask for", async () => {
    assert.equal((await call("POST", `/api/reservations/${ids.b}/check-in`, {}, owner)).status, 200);
    const close = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(close.status, 200, JSON.stringify(close.body));
    const d = await dash();
    assert.equal(d.date, "2026-10-02");
    assert.deepEqual(d.departures.map((x: any) => x.lastName), ["Alpha"]);
    const co = d.departures[0].checkout;
    assert.equal(co.balanceCents, 9168, "night 1 posted by close day: $75 + $16.68 tax");
    assert.equal(co.unpostedCents, 0);
    assert.equal(co.payNowCents, 9168);
    assert.equal(d.tiles.stayovers.count, 2);
  });

  it("check-out is refused until paid, then works; the list empties", async () => {
    const dep = (await dash()).departures[0];
    assert.equal((await call("POST", `/api/reservations/${dep.id}/check-out`, {}, owner)).status, 409);
    const pay = await call("POST", `/api/folios/${dep.checkout.folioId}/payments`, { ...card, amountCents: dep.checkout.payNowCents, idempotencyKey: key() }, owner);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    const out = await call("POST", `/api/reservations/${dep.id}/check-out`, {}, owner);
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const d = await dash();
    assert.equal(d.departures.length, 0);
    assert.equal(d.tiles.departures.done, 1);
  });

  it("counts nights not posted yet (same-day check-out of a new walk-in)", async () => {
    const id = await book("Delta", "108", "2026-10-02", "2026-10-04", true);
    const p = (await call("GET", `/api/reservations/${id}/checkout-preview`, undefined, owner)).body;
    assert.equal(p.balanceCents, 0);
    assert.equal(p.unpostedNights, 1);
    assert.equal(p.dueCents, 9168);
    const f = (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body;
    assert.equal((await call("POST", `/api/folios/${f.folio.id}/payments`, { ...card, amountCents: p.payNowCents, idempotencyKey: key() }, owner)).status, 200);
    const out = await call("POST", `/api/reservations/${id}/check-out`, {}, owner);
    assert.equal(out.status, 200, JSON.stringify(out.body));
  });

  it("deposit is counted against what's due", async () => {
    assert.equal((await call("POST", `/api/reservations/${ids.c}/deposit`, { ...card, idempotencyKey: key() }, owner)).status, 200);
    const p = (await call("GET", `/api/reservations/${ids.c}/checkout-preview`, undefined, owner)).body;
    assert.equal(p.dueCents, 9168);
    assert.equal(p.depositCoversCents, 9168);
    assert.equal(p.payNowCents, 0);
  });

  it("reservation search: filters combine like a classic PMS", async () => {
    const find = async (qs: string) => {
      const r = await call("GET", `/api/reservation-search?${qs}`, undefined, owner);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.rows.map((x: any) => x.lastName);
    };
    assert.deepEqual(await find("lastName=char"), ["Charlie"]);
    assert.deepEqual(await find("departureFrom=2026-10-03&departureTo=2026-10-03&status=live"), ["Bravo", "Charlie"]);
    assert.deepEqual(await find("departureFrom=2026-10-03&departureTo=2026-10-03&status=not_cancelled"), ["Bravo", "Charlie", "Delta"], "Delta left early: departure became Oct 3");
    assert.deepEqual(await find("status=checked_out&sort=lastName"), ["Alpha", "Delta"]);
    assert.deepEqual(await find("room=106"), ["Bravo"]);
    assert.deepEqual(await find("lastName=%25"), [], "% is a letter, not a wildcard");

    await pg.query(`update reservations set legacy_confirmation = '30684', crs_confirmation = 'L7HZ8LM77R', arrival_date = '2026-08-01', license_plate = 'ABC123', payment_type = 'MC' where id = $1`, [ids.c]);
    assert.deepEqual(await find("conf=30684"), ["Charlie"]);
    assert.deepEqual(await find("conf=L7HZ8&confIn=shr"), ["Charlie"]);
    assert.deepEqual(await find("conf=30684&confIn=shr"), []);
    assert.deepEqual(await find("taxExempt=yes"), ["Charlie"], "arrived Aug 1: past 30 nights");
    assert.deepEqual(await find("plate=abc"), ["Charlie"]);
    assert.deepEqual(await find("paymentType=MC"), ["Charlie"]);

    const a = (await call("GET", `/api/reservation-search?lastName=Alpha`, undefined, owner)).body.rows[0];
    assert.equal(a.balanceCents, 0);
    assert.ok(a.folioNumber);
    assert.deepEqual(await find(`folio=${a.folioNumber}`), ["Alpha"]);
  });

  it("another date shows that day's lists without check-out amounts", async () => {
    const d = await dash("2026-10-03");
    assert.deepEqual(d.departures.map((x: any) => x.lastName), ["Bravo", "Charlie"]);
    assert.equal(d.departures[0].checkout, null);
  });
});
