/**
 * Direct Expedia / Booking.com, prepared only: no live mode, mapping checks,
 * preview of what would be sent (nothing sent), test bookings marked TEST and
 * cleaned up, readiness checklist.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const { call, owner, pg } = await testHotel("2026-10-01");
let types: any[], bar: any;

describe("Direct OTA connections (prepared)", () => {
  it("starts off; live mode doesn't exist yet", async () => {
    const r = (await call("GET", "/api/ota-direct", undefined, owner)).body;
    assert.deepEqual(r.channels.map((c: any) => [c.channel, c.mode]), [["expedia", "off"], ["booking_com", "off"]]);
    assert.equal(r.liveAvailable, false);
    assert.equal(r.channels[0].checklist.find((x: any) => x.key === "partner").done, false);
    types = r.roomTypes; bar = r.ratePlans.find((p: any) => p.code === "EXP-NIGHT") ?? r.ratePlans[0];
    assert.equal((await call("PUT", "/api/ota-direct/expedia", { mode: "live" }, owner)).status, 400);
  });

  it("maps rooms and rates; bad mappings refused", async () => {
    assert.equal((await call("PUT", "/api/ota-direct/expedia", { roomMap: { [types[0].id]: "R1", [types[1].id]: "R1" } }, owner)).status, 400, "OTA room ids unique");
    assert.equal((await call("PUT", "/api/ota-direct/expedia", { roomMap: { "00000000-0000-4000-8000-000000000000": "R9" } }, owner)).status, 400);
    const r = await call("PUT", "/api/ota-direct/expedia", { otaHotelId: "12345678", roomMap: Object.fromEntries(types.map((t, i) => [t.id, `ROOM-${i + 1}`])), rateMap: { [bar.id]: "RP-100" } }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = (await call("GET", "/api/ota-direct", undefined, owner)).body.channels[0];
    assert.equal(c.checklist.find((x: any) => x.key === "rooms").done, true);
  });

  it("preview shows rooms left, prices and restrictions, and says nothing was sent", async () => {
    const before = (await pg.query(`select count(*)::int n from crs_messages`)).rows[0].n;
    const p = await call("GET", "/api/ota-direct/expedia/preview?days=3", undefined, owner);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.sent, false);
    assert.equal(p.body.updates[0].availability.length, 3);
    assert.equal(p.body.updates[0].rates[0].otaRatePlanId, "RP-100");
    assert.ok(p.body.updates[0].rates[0].nights[0].priceCents > 0);
    assert.equal((await pg.query(`select count(*)::int n from crs_messages`)).rows[0].n, before, "nothing queued");
  });

  it("test booking needs test mode; creates a TEST Expedia reservation; clear cancels it", async () => {
    assert.equal((await call("POST", "/api/ota-direct/expedia/test-booking", {}, owner)).status, 409);
    await call("PUT", "/api/ota-direct/expedia", { mode: "test" }, owner);
    const t = await call("POST", "/api/ota-direct/expedia/test-booking", { otaRoomId: "ROOM-1" }, owner);
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.match(t.body.otaConfirmation, /^TEST-/);
    const [res] = (await pg.query(`select channel, source_code, is_test, ota_confirmation from reservations where id = $1`, [t.body.reservationId])).rows;
    assert.deepEqual([res.channel, res.source_code, res.is_test, res.ota_confirmation], ["expedia", "EXPEDIA", true, t.body.otaConfirmation]);
    const c = (await call("GET", "/api/ota-direct", undefined, owner)).body.channels[0];
    assert.equal(c.openTestBookings, 1);
    assert.equal(c.checklist.find((x: any) => x.key === "test").done, true);
    const clr = await call("POST", "/api/ota-direct/expedia/clear-tests", {}, owner);
    assert.equal(clr.body.cancelled, 1);
    assert.equal((await pg.query(`select status from reservations where id = $1`, [t.body.reservationId])).rows[0].status, "cancelled");
  });
});
