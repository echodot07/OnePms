import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
const number = (id: string | null) => Object.entries(rooms).find(([, v]) => v === id)?.[0] ?? null;

const book = async (last: string, arrivalDate: string, departureDate: string, roomId?: string) => {
  const r = await call("POST", "/api/reservations", {
    guest: { firstName: "Pre", lastName: last }, arrivalDate, departureDate, roomTypeId: types.QBSK, ...(roomId ? { roomId } : {}),
    adults: 1, children: 0, channel: "phone",
  }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};

describe("pre-assign rooms", () => {
  const ids: Record<string, string> = {};
  before(async () => {
    types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    ids.busy = await book("Busy", BD, "2026-10-20", rooms["105"]);
    const [p] = (await pg.query(`select id from properties`)).rows;
    await pg.query(`insert into room_blocks (property_id, room_id, start_date, end_date, reason) values ($1, $2, '2026-10-01', '2026-10-30', 'out_of_order')`, [p.id, rooms["106"]]);
    ids.a = await book("Able", "2026-10-05", "2026-10-08");
    ids.b = await book("Baker", "2026-10-06", "2026-10-09");
    ids.c = await book("Cole", "2026-10-08", "2026-10-10");
  });

  it("suggests free rooms, never the same room for overlapping stays", async () => {
    const r = await call("POST", "/api/reservations/pre-assign/plan", { reservationIds: [ids.a, ids.b, ids.c, ids.busy] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const by = Object.fromEntries(r.body.rows.map((x: any) => [x.guestName.split(",")[0], x]));
    assert.deepEqual(Object.keys(by).sort(), ["Able", "Baker", "Cole"], "the one with a room is left out");
    assert.equal(number(by.Able.suggestedRoomId), "107", "105 is taken, 106 is out of order");
    assert.equal(number(by.Baker.suggestedRoomId), "108", "overlaps Able");
    assert.equal(number(by.Cole.suggestedRoomId), "107", "starts the day Able leaves");
    assert.ok(!by.Able.candidates.some((c: any) => ["105", "106"].includes(c.number)));
  });

  it("assigns each one on its own; a clash fails only that one", async () => {
    const r = await call("POST", "/api/reservations/pre-assign", { assignments: [
      { reservationId: ids.a, roomId: rooms["107"] }, { reservationId: ids.b, roomId: rooms["107"] }, { reservationId: ids.c, roomId: rooms["107"] },
    ] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.assigned, 2);
    assert.equal(r.body.failed, 1);
    assert.match(r.body.results[1].error, /already booked/);
    const again = await call("POST", "/api/reservations/pre-assign", { assignments: [{ reservationId: ids.a, roomId: rooms["109"] }] }, owner);
    assert.match(again.body.results[0].error, /already has room 107/);
    const plan = await call("POST", "/api/reservations/pre-assign/plan", { reservationIds: [ids.a, ids.b, ids.c] }, owner);
    assert.equal(plan.body.rows.length, 1);
    assert.equal(number(plan.body.rows[0].suggestedRoomId), "108");
  });

  it("housekeeping (no reservation changes) can't pre-assign", async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const hk = roles.find((x: any) => x.name === "Housekeeping");
    await call("POST", "/api/users", { email: "hk@example.com", displayName: "HK", roleId: hk.id, password: "housekeeping pass 9" }, owner);
    const c = (await call("POST", "/api/auth/login", { email: "hk@example.com", password: "housekeeping pass 9" })).cookie!;
    assert.equal((await call("POST", "/api/reservations/pre-assign/plan", { reservationIds: [ids.b] }, c)).status, 403);
  });
});
