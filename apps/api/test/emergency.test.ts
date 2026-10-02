/**
 * Emergency mode: a read-only list of checked-in guests by room, for an
 * evacuation. Shows occupied rooms, headcount and accessible rooms.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner } = await testHotel(BD);
let types: Record<string, string> = {}, rooms: Record<string, string> = {};

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
});

describe("Emergency mode", () => {
  it("empty when nobody is checked in", async () => {
    const r = await call("GET", "/api/emergency", undefined, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.totals.occupiedRooms, 0);
    assert.ok(r.body.generatedAt);
  });

  it("lists a checked-in guest by room with headcount", async () => {
    const roomNo = Object.keys(rooms)[0]!;
    const made = await call("POST", "/api/reservations", {
      guest: { firstName: "Grace", lastName: "Hopper" }, arrivalDate: BD, departureDate: "2026-10-03",
      roomTypeId: (await call("GET", `/api/rooms`, undefined, owner)).body.find((x: any) => x.number === roomNo).roomTypeId,
      adults: 1, children: 1, channel: "walk_in", roomId: rooms[roomNo], checkInNow: true,
    }, owner);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const r = await call("GET", "/api/emergency", undefined, owner);
    assert.equal(r.body.totals.occupiedRooms, 1);
    assert.equal(r.body.totals.guests, 2);
    const row = r.body.rooms.find((x: any) => x.room === roomNo);
    assert.ok(row, "the occupied room is listed");
    assert.equal(row.guest, "Grace Hopper");
    assert.equal(row.occupants, 2);
  });

  it("needs a signed-in user", async () => {
    assert.equal((await call("GET", "/api/emergency")).status, 401);
  });
});
