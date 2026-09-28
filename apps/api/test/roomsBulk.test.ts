/** Adding a run of rooms at once (e.g. 101–124), then changing one room's type. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const { call, owner, pg } = await testHotel("2026-10-01");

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

  it("removes a room for good: new room deleted, room with history hidden; number can be reused; CRS told", async () => {
    const [a] = (await call("GET", "/api/room-types", undefined, owner)).body;
    await call("POST", "/api/rooms/bulk", { from: "951", to: "952", roomTypeId: a.id }, owner);
    let rooms = (await call("GET", "/api/rooms", undefined, owner)).body;
    const r951 = rooms.find((x: any) => x.number === "951"), r952 = rooms.find((x: any) => x.number === "952");
    const queued = async () => (await pg.query(`select count(*)::int n from crs_messages where message_type = 'ari_avail'`)).rows[0].n;
    const q0 = await queued();
    const d1 = await call("DELETE", `/api/rooms/${r951.id}`, undefined, owner);
    assert.equal(d1.status, 200, JSON.stringify(d1.body));
    assert.equal(d1.body.deleted, true);
    assert.equal((await pg.query(`select count(*)::int n from rooms where id = $1`, [r951.id])).rows[0].n, 0);
    assert.ok((await queued()) > q0 || (await pg.query(`select count(*)::int n from crs_messages where message_type = 'ari_avail' and payload::text like '%room removed%'`)).rows[0].n > 0, "availability queued for the CRS");
    // Room with history (a housekeeping/status record pointing at it) is kept hidden.
    await pg.query(`insert into room_blocks (property_id, room_id, start_date, end_date, reason, released_at) select property_id, id, '2026-09-01', '2026-09-02', 'old', now() from rooms where id = $1`, [r952.id]);
    const d2 = await call("DELETE", `/api/rooms/${r952.id}`, undefined, owner);
    assert.equal(d2.status, 200, JSON.stringify(d2.body));
    rooms = (await call("GET", "/api/rooms", undefined, owner)).body;
    assert.ok(!rooms.some((x: any) => x.number === "951" || x.number === "952"), "gone from the list");
    const [row] = (await pg.query(`select is_active, removed_at from rooms where id = $1`, [r952.id])).rows;
    assert.equal(d2.body.deleted, false, "kept for history");
    assert.equal(row.is_active, false);
    assert.ok(row.removed_at);
    // Same numbers can be added again.
    const again = await call("POST", "/api/rooms/bulk", { from: "951", to: "952", roomTypeId: a.id }, owner);
    assert.deepEqual(again.body.created, ["951", "952"]);
    assert.equal((await call("PATCH", `/api/rooms/${r952.id}`, { floor: 3 }, owner)).status, 404, "removed room can't be edited");
  });

  it("won't remove a room with a current block", async () => {
    const rooms = (await call("GET", "/api/rooms", undefined, owner)).body;
    const r = rooms.find((x: any) => x.number === "951");
    await pg.query(`insert into room_blocks (property_id, room_id, start_date, end_date, reason) values ($1, $2, '2026-10-01', '2026-10-05', 'repair')`, [r.propertyId, r.id]);
    assert.equal((await call("DELETE", `/api/rooms/${r.id}`, undefined, owner)).status, 409);
  });
});
