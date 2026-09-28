/** Adding a run of rooms at once (e.g. 101–124), then changing one room's type. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const { call, owner } = await testHotel("2026-10-01");

describe("Add rooms in a range", () => {
  it("adds 901–924 with floors from the number, skips ones that exist, then changes a type", async () => {
    const types = (await call("GET", "/api/room-types", undefined, owner)).body;
    const [a, b] = types;
    await call("POST", "/api/rooms", { number: "905", roomTypeId: a.id, floor: 9, notes: null, isActive: true }, owner);
    const r = await call("POST", "/api/rooms/bulk", { from: "901", to: "924", roomTypeId: a.id }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created.length, 23);
    assert.deepEqual(r.body.skipped, ["905"]);
    const rooms = (await call("GET", "/api/rooms", undefined, owner)).body;
    const r924 = rooms.find((x: any) => x.number === "924");
    assert.equal(r924.floor, 9);
    assert.equal(r924.roomTypeId, a.id);
    const c = await call("PATCH", `/api/rooms/${r924.id}`, { roomTypeId: b.id }, owner);
    assert.equal(c.status, 200);
    assert.equal(c.body.roomTypeId, b.id);
  });

  it("keeps leading zeros and a letter in front; floor can be none", async () => {
    const [a] = (await call("GET", "/api/room-types", undefined, owner)).body;
    const r = await call("POST", "/api/rooms/bulk", { from: "001", to: "003", prefix: "B", roomTypeId: a.id, floor: null }, owner);
    assert.deepEqual(r.body.created, ["B001", "B002", "B003"]);
    const b2 = (await call("GET", "/api/rooms", undefined, owner)).body.find((x: any) => x.number === "B002");
    assert.equal(b2.floor, null);
  });

  it("refuses backwards ranges, too many rooms, and other hotels' room types", async () => {
    const [a] = (await call("GET", "/api/room-types", undefined, owner)).body;
    assert.equal((await call("POST", "/api/rooms/bulk", { from: "124", to: "101", roomTypeId: a.id }, owner)).status, 400);
    assert.equal((await call("POST", "/api/rooms/bulk", { from: "1000", to: "1600", roomTypeId: a.id }, owner)).status, 400);
    assert.equal((await call("POST", "/api/rooms/bulk", { from: "1", to: "2", roomTypeId: "00000000-0000-4000-8000-000000000000" }, owner)).status, 400);
  });
});
