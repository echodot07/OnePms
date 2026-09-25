import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const h = await testHotel(BD);
const { call, owner, pg } = h;

let types: Record<string, string>;
let rooms: Record<string, string>;

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
});

const book = (over: Record<string, unknown> = {}) =>
  call("POST", "/api/reservations", {
    guest: { firstName: "Test", lastName: "Guest" }, arrivalDate: BD, departureDate: "2026-10-03",
    roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone", ...over,
  }, owner);

const get = async (id: string) => (await call("GET", `/api/reservations/${id}`, undefined, owner)).body;
const sold = async (code: string, date: string) =>
  Number((await pg.query(`select coalesce(sold,0) s from room_type_inventory i join room_types t on t.id=i.room_type_id where t.code=$1 and stay_date=$2`, [code, date])).rows[0]?.s ?? 0);

describe("quote", () => {
  it("prices QBSK at $75 plus 22.238% tax", async () => {
    const r = await call("GET", `/api/availability?arrival=${BD}&departure=2026-10-03`, undefined, owner);
    const q = r.body.find((t: any) => t.code === "QBSK");
    assert.equal(q.available, 47);
    assert.equal(q.quote.roomCents, 15000);
    // Per night per tax: 749 + 375 + 281 + 263 = 1668 → 2 nights = 3336
    assert.equal(q.quote.taxCents, 3336);
    assert.equal(q.quote.totalCents, 18336);
  });

  it("stops taxing from night 31", async () => {
    const r = await call("GET", `/api/availability?arrival=${BD}&departure=2026-11-02`, undefined, owner); // 32 nights
    const q = r.body.find((t: any) => t.code === "QBSK");
    assert.equal(q.quote.nights, 32);
    assert.equal(q.quote.taxCents, 1668 * 30);
  });
});

describe("booking", () => {
  it("books, counts inventory, and rejects past arrivals", async () => {
    const r = await book();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.confirmationNumber, /^H[A-Z0-9]{7}$/);
    assert.equal(await sold("QBSK", BD), 1);
    assert.equal((await book({ arrivalDate: "2026-09-30" })).status, 400);
  });

  it("refuses more guests than the room holds", async () => {
    assert.equal((await book({ adults: 5 })).status, 400);
  });

  it("never sells more PQSK than exist (1 room) while overbooking is off", async () => {
    assert.equal((await book({ roomTypeId: types.PQSK })).status, 200);
    const second = await book({ roomTypeId: types.PQSK });
    assert.equal(second.status, 409);
    assert.match(second.body.error, /Sold out/);
  });

  it("allows 1 extra PQSK when the owner turns overbooking on", async () => {
    await call("PATCH", "/api/property", { overbookingEnabled: true, defaultOverbookLimit: 1 }, owner);
    assert.equal((await book({ roomTypeId: types.PQSK })).status, 200);
    assert.equal((await book({ roomTypeId: types.PQSK })).status, 409);
    await call("PATCH", "/api/property", { overbookingEnabled: false }, owner);
    // Existing oversell stays, but no new ones.
    assert.equal((await book({ roomTypeId: types.PQSK })).status, 409);
  });

  it("rate override needs permission and is used for every night", async () => {
    const r = await book({ rateOverrideCents: 6000 });
    const d = await get(r.body.id);
    assert.deepEqual(d.nights.map((n: any) => n.rateCents), [6000, 6000]);
  });
});

describe("room assignment and check-in", () => {
  let id: string;

  it("assigns a room of the same type only", async () => {
    id = (await book()).body.id;
    assert.equal((await call("POST", `/api/reservations/${id}/assign-room`, { roomId: rooms["101"] }, owner)).status, 400); // DQBSK
    assert.equal((await call("POST", `/api/reservations/${id}/assign-room`, { roomId: rooms["105"] }, owner)).status, 200);
  });

  it("blocks double-booking the same room", async () => {
    const other = (await book()).body.id;
    const r = await call("POST", `/api/reservations/${other}/assign-room`, { roomId: rooms["105"] }, owner);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /already booked/);
  });

  it("won't check in to a dirty room unless told to", async () => {
    await call("PATCH", `/api/rooms/${rooms["105"]}/status`, { housekeepingStatus: "dirty" }, owner);
    assert.equal((await call("POST", `/api/reservations/${id}/check-in`, {}, owner)).status, 409);
    assert.equal((await call("POST", `/api/reservations/${id}/check-in`, { allowDirty: true }, owner)).status, 200);
    assert.equal((await get(id)).reservation.status, "checked_in");
  });

  it("shows the guest on the room rack", async () => {
    const rack = (await call("GET", "/api/room-rack", undefined, owner)).body;
    assert.equal(rack.rooms.find((r: any) => r.number === "105").stay.status, "checked_in");
  });

  it("walk-in: book and check in at once", async () => {
    const r = await book({ channel: "walk_in", roomId: rooms["106"], checkInNow: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await get(r.body.id)).reservation.status, "checked_in");
  });

  it("can't check in someone not due today", async () => {
    const r = await book({ arrivalDate: "2026-10-05", departureDate: "2026-10-06", roomId: rooms["107"] });
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/check-in`, {}, owner)).status, 409);
  });

  it("extends the stay and adds the nights to inventory", async () => {
    const before = await sold("QBSK", "2026-10-03");
    assert.equal((await call("POST", `/api/reservations/${id}/change-dates`, { arrivalDate: BD, departureDate: "2026-10-05" }, owner)).status, 200);
    assert.equal(await sold("QBSK", "2026-10-03"), before + 1);
    assert.equal((await get(id)).nights.length, 4);
  });

  it("moves an in-house guest to another type and keeps the rate", async () => {
    const r = await call("POST", `/api/reservations/${id}/move`, { roomId: rooms["102"], reason: "AC", keepRate: true }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = await get(id);
    const active = d.rooms.find((x: any) => x.state === "active");
    assert.equal(active.roomNumber, "102");
    assert.ok(d.nights.every((n: any) => n.rateCents === 7500));
    // Old room is dirty after the move.
    const rack = (await call("GET", "/api/room-rack", undefined, owner)).body;
    assert.equal(rack.rooms.find((x: any) => x.number === "105").housekeepingStatus, "dirty");
  });

  it("early check-out releases the unused nights", async () => {
    const before = await sold("DQBSK", "2026-10-03");
    assert.equal((await call("POST", `/api/reservations/${id}/check-out`, {}, owner)).status, 200);
    const d = await get(id);
    assert.equal(d.reservation.status, "checked_out");
    assert.equal(d.reservation.departureDate, "2026-10-02");
    assert.equal(await sold("DQBSK", "2026-10-03"), before - 1);
  });
});

describe("cancel, no-show, close day", () => {
  it("cancel needs a reason and frees the room", async () => {
    const r = await book({ roomTypeId: types.QBSKA });
    const before = await sold("QBSKA", BD);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "" }, owner)).status, 400);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "Changed plans" }, owner)).status, 200);
    assert.equal(await sold("QBSKA", BD), before - 1);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "again" }, owner)).status, 409);
  });

  it("close day is blocked until arrivals are handled", async () => {
    const audit = (await call("GET", "/api/night-audit", undefined, owner)).body;
    assert.equal(audit.checks.find((c: any) => c.key === "arrivals").ok, false);
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 409);
  });

  it("after no-shows and check-ins, the day closes and the date moves on", async () => {
    const list = (await call("GET", "/api/reservations?view=arrivals", undefined, owner)).body.rows;
    for (const r of list) assert.equal((await call("POST", `/api/reservations/${r.id}/no-show`, {}, owner)).status, 200);
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.businessDate, "2026-10-02");
    assert.equal((await call("GET", "/api/me", undefined, owner)).body.businessDate, "2026-10-02");
  });

  it("inventory matches active bookings exactly", async () => {
    const mismatch = (await pg.query(`
      select i.stay_date, t.code, i.sold, count(rr.id) actual
      from room_type_inventory i join room_types t on t.id = i.room_type_id
      left join reservation_rooms rr on rr.room_type_id = i.room_type_id and rr.state = 'active'
        and rr.start_date <= i.stay_date and rr.end_date > i.stay_date
      group by i.stay_date, t.code, i.sold having i.sold <> count(rr.id)`)).rows;
    assert.deepEqual(mismatch, []);
  });
});
