import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
});

const pqskLeft = async (arrival: string, departure: string) =>
  (await call("GET", `/api/availability?arrival=${arrival}&departure=${departure}`, undefined, owner)).body.types.find((t: any) => t.code === "PQSK").available;
const rack = async (n: string) => (await call("GET", "/api/room-rack", undefined, owner)).body.rooms.find((r: any) => r.number === n);
const book = (over: object) => call("POST", "/api/reservations", {
  guest: { firstName: "Ops", lastName: "Guest" }, arrivalDate: BD, departureDate: "2026-10-02", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone", ...over,
}, owner);

describe("out of order", () => {
  it("needs a reason and a return date", async () => {
    assert.equal((await call("PATCH", `/api/rooms/${rooms["314"]}/status`, { serviceStatus: "out_of_order", reason: "Leak" }, owner)).status, 400);
  });

  it("removes the room from sale for those nights only", async () => {
    assert.equal(await pqskLeft(BD, "2026-10-02"), 1);
    const r = await call("PATCH", `/api/rooms/${rooms["314"]}/status`, { serviceStatus: "out_of_order", reason: "Leak", until: "2026-10-03" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await pqskLeft(BD, "2026-10-03"), 0);
    assert.equal(await pqskLeft("2026-10-03", "2026-10-04"), 1);
    assert.equal((await book({ roomTypeId: types.PQSK })).status, 409);
    const r314 = await rack("314");
    assert.equal(r314.serviceStatus, "out_of_order");
    assert.equal(r314.outOfOrderUntil, "2026-10-03");
  });

  it("back in service: sellable again and needs cleaning", async () => {
    assert.equal((await call("PATCH", `/api/rooms/${rooms["314"]}/status`, { serviceStatus: "in_service" }, owner)).status, 200);
    assert.equal(await pqskLeft(BD, "2026-10-03"), 1);
    const r314 = await rack("314");
    assert.equal(r314.serviceStatus, "in_service");
    assert.equal(r314.housekeepingStatus, "dirty");
  });

  it("refused when a guest is booked into that room", async () => {
    const r = await book({ roomTypeId: types.PQSK, roomId: rooms["314"] });
    assert.equal(r.status, 200);
    const b = await call("PATCH", `/api/rooms/${rooms["314"]}/status`, { serviceStatus: "out_of_order", reason: "Paint", until: "2026-10-02" }, owner);
    assert.equal(b.status, 409);
    assert.match(b.body.error, /Move them/);
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });

  it("refused when the room type is fully booked", async () => {
    const r = await book({ roomTypeId: types.PQSK });
    const b = await call("PATCH", `/api/rooms/${rooms["314"]}/status`, { serviceStatus: "out_of_order", reason: "Paint", until: "2026-10-02" }, owner);
    assert.equal(b.status, 409);
    assert.match(b.body.error, /fully booked/);
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });

  it("a blocked room can't be picked for a booking", async () => {
    await call("PATCH", `/api/rooms/${rooms["119"]}/status`, { serviceStatus: "out_of_order", reason: "Carpet", until: "2026-10-02" }, owner);
    const free = (await call("GET", `/api/available-rooms?roomTypeId=${types.QBSK}&from=${BD}&to=2026-10-02`, undefined, owner)).body;
    assert.ok(!free.some((r: any) => r.number === "119"));
  });

  it("room type can't change while the room has a block", async () => {
    const r = await call("PATCH", `/api/rooms/${rooms["119"]}`, { roomTypeId: types.DQBSK }, owner);
    assert.equal(r.status, 409);
  });
});

describe("housekeeping", () => {
  let housekeeper = "";
  let hkCookie = "";

  before(async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const hk = roles.find((r: any) => r.name === "Housekeeping");
    housekeeper = (await call("POST", "/api/users", { email: "hk@example.com", displayName: "Maria HK", roleId: hk.id, password: "housekeeping pass 1" }, owner)).body.id;
    hkCookie = (await call("POST", "/api/auth/login", { email: "hk@example.com", password: "housekeeping pass 1" })).cookie!;
    // A guest in 105 (stayover) and 314 dirty from earlier.
    const r = await book({ roomId: rooms["105"], checkInNow: true, channel: "walk_in", departureDate: "2026-10-05" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  });

  it("generates the list once: dirty vacant rooms get a checkout clean", async () => {
    const g = await call("POST", "/api/housekeeping/generate", {}, owner);
    assert.equal(g.status, 200);
    assert.ok(g.body.created >= 1);
    assert.equal((await call("POST", "/api/housekeeping/generate", {}, owner)).body.created, 0);
    const board = (await call("GET", "/api/housekeeping", undefined, owner)).body;
    const r314 = board.rooms.find((r: any) => r.number === "314");
    assert.equal(r314.tasks[0].taskType, "checkout_clean");
    assert.equal(board.rooms.find((r: any) => r.number === "105").occupancy, "stayover");
    assert.ok(board.housekeepers.some((h: any) => h.name === "Maria HK"));
  });

  it("assign → start → done → inspect fail → redo → inspect pass", async () => {
    const board = (await call("GET", "/api/housekeeping", undefined, owner)).body;
    const task = board.rooms.find((r: any) => r.number === "314").tasks[0];
    assert.equal((await call("PATCH", `/api/housekeeping/tasks/${task.id}`, { assignedTo: housekeeper }, owner)).status, 200);
    assert.equal((await call("PATCH", `/api/housekeeping/tasks/${task.id}`, { status: "in_progress" }, hkCookie)).status, 200);
    assert.equal((await rack("314")).housekeepingStatus, "in_progress");
    assert.equal((await call("PATCH", `/api/housekeeping/tasks/${task.id}`, { status: "done" }, hkCookie)).status, 200);
    assert.equal((await rack("314")).housekeepingStatus, "clean");
    assert.equal((await call("POST", `/api/housekeeping/tasks/${task.id}/inspect`, { passed: false }, owner)).status, 400, "failing needs a note");
    assert.equal((await call("POST", `/api/housekeeping/tasks/${task.id}/inspect`, { passed: false, notes: "Hair in tub" }, owner)).status, 200);
    assert.equal((await rack("314")).housekeepingStatus, "dirty");
    await call("PATCH", `/api/housekeeping/tasks/${task.id}`, { status: "done" }, hkCookie);
    assert.equal((await call("POST", `/api/housekeeping/tasks/${task.id}/inspect`, { passed: true }, owner)).status, 200);
    assert.equal((await rack("314")).housekeepingStatus, "inspected");
  });

  it("housekeepers can't take payments or see folios", async () => {
    assert.equal((await call("GET", "/api/payments", undefined, hkCookie)).status, 403);
  });

  it("stayover clean every N nights (owner setting)", async () => {
    await call("PATCH", "/api/property", { stayoverServiceDays: 1 }, owner);
    await pg.query(`update rooms set housekeeping_status='clean'`);
    // Close day so the guest in 105 has 1 night in.
    const due = (await call("GET", "/api/reservations?view=arrivals", undefined, owner)).body.rows;
    for (const r of due) await call("POST", `/api/reservations/${r.id}/no-show`, {}, owner);
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    await call("POST", "/api/housekeeping/generate", {}, owner);
    const board = (await call("GET", "/api/housekeeping", undefined, owner)).body;
    assert.equal(board.rooms.find((r: any) => r.number === "105").tasks[0]?.taskType, "stayover");
  });
});

describe("maintenance", () => {
  it("work order that takes a room out, then puts it back", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const t = await call("POST", "/api/maintenance", { roomId: rooms["220"], category: "hvac", priority: "urgent", description: "AC not cooling", outOfOrderUntil: "2026-10-10" }, owner);
    assert.equal(t.status, 200, JSON.stringify(t.body));
    let list = (await call("GET", "/api/maintenance", undefined, owner)).body;
    const ticket = list.tickets.find((x: any) => x.id === t.body.id);
    assert.equal(ticket.block.endDate, "2026-10-10");
    assert.equal((await rack("220")).serviceStatus, "out_of_order");
    assert.equal((await call("PATCH", `/api/maintenance/${t.body.id}`, { status: "done" }, owner)).status, 400, "needs what was done");
    const done = await call("PATCH", `/api/maintenance/${t.body.id}`, { status: "done", resolution: "Replaced capacitor", costCents: 8500, backInService: true }, owner);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await rack("220")).serviceStatus, "in_service");
    list = (await call("GET", "/api/maintenance?view=done", undefined, owner)).body;
    assert.ok(list.tickets.some((x: any) => x.id === t.body.id && x.costCents === 8500));
    void bd;
  });

  it("block that ends on its own when the date passes", async () => {
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const next = new Date(bd + "T00:00:00Z"); next.setUTCDate(next.getUTCDate() + 1);
    const t = await call("POST", "/api/maintenance", { roomId: rooms["221"], category: "plumbing", priority: "normal", description: "Toilet running", outOfOrderUntil: next.toISOString().slice(0, 10) }, owner);
    assert.equal(t.status, 200);
    // Guests due out must leave before closing.
    for (const d of (await call("GET", "/api/reservations?view=departures", undefined, owner)).body.rows) {
      const f = (await call("GET", `/api/reservations/${d.id}/folio`, undefined, owner)).body;
      if (f.balanceCents > 0) await call("POST", `/api/folios/${f.folio.id}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: f.balanceCents, idempotencyKey: `x-${d.id}` }, owner);
      await call("POST", `/api/reservations/${d.id}/check-out`, {}, owner);
    }
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    assert.equal((await rack("221")).serviceStatus, "in_service");
  });

  it("inventory out-of-order counts match the open blocks", async () => {
    const bad = (await pg.query(`
      select i.stay_date, t.code, i.out_of_order, count(b.id) actual
      from room_type_inventory i join room_types t on t.id = i.room_type_id
      left join rooms r on r.room_type_id = i.room_type_id
      left join room_blocks b on b.room_id = r.id and b.start_date <= i.stay_date and b.end_date > i.stay_date
      group by i.stay_date, t.code, i.out_of_order having i.out_of_order <> count(b.id)`)).rows;
    assert.deepEqual(bad, []);
  });
});
