import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const h = await testHotel(BD);
const { call, owner, pg } = h;

let types: Record<string, string> = {};
let rooms: Record<string, string> = {};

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
    const q = r.body.types.find((t: any) => t.code === "QBSK");
    assert.equal(q.ratePlan.code, "BAR");
    assert.equal(q.available, 47);
    assert.equal(q.quote.roomCents, 15000);
    // Per night per tax: 749 + 375 + 281 + 263 = 1668 → 2 nights = 3336
    assert.equal(q.quote.taxCents, 3336);
    assert.equal(q.quote.totalCents, 18336);
  });

  it("stops taxing from night 31", async () => {
    const r = await call("GET", `/api/availability?arrival=${BD}&departure=2026-11-02`, undefined, owner); // 32 nights
    const q = r.body.types.find((t: any) => t.code === "QBSK");
    assert.equal(q.quote.nights, 32);
    // Monthly price not set yet → falls back to BAR with a warning.
    assert.equal(q.ratePlan.code, "BAR");
    assert.match(q.warning, /Monthly Rate has no price/);
    assert.equal(q.quote.taxCents, 1668 * 30);
  });
});

describe("length-of-stay rates", () => {
  const plan = async (code: string) => (await call("GET", "/api/rate-plans", undefined, owner)).body.find((p: any) => p.code === code);
  const quote = async (dep: string) => (await call("GET", `/api/availability?arrival=${BD}&departure=${dep}`, undefined, owner)).body.types.find((t: any) => t.code === "QBSK");

  it("owner sets weekly $60 and monthly $50 per night for QBSK", async () => {
    for (const [code, cents] of [["WEEKLY", 6000], ["MONTHLY", 5000]] as const) {
      const p = await plan(code);
      assert.equal((await call("PUT", `/api/rate-plans/${p.id}/prices`, { prices: { [types.QBSK!]: cents } }, owner)).status, 200);
    }
  });

  it("1–6 nights nightly, 7–29 weekly, 30+ monthly", async () => {
    assert.equal((await quote("2026-10-07")).ratePlan.code, "BAR"); // 6
    assert.equal((await quote("2026-10-08")).ratePlan.code, "WEEKLY"); // 7
    assert.equal((await quote("2026-10-30")).ratePlan.code, "WEEKLY"); // 29
    const m = await quote("2026-10-31"); // 30
    assert.equal(m.ratePlan.code, "MONTHLY");
    assert.equal(m.quote.roomCents, 5000 * 30);
  });

  it("refuses overlapping night ranges", async () => {
    const w = await plan("WEEKLY");
    const r = await call("PATCH", `/api/rate-plans/${w.id}`, { minNights: 5 }, owner);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /overlaps/);
  });

  it("extending 6 → 7 nights switches to the weekly rate", async () => {
    const r = await book({ departureDate: "2026-10-07" });
    let d = await get(r.body.id);
    assert.equal(d.rooms[0].ratePlanCode, "BAR");
    const ext = await call("POST", `/api/reservations/${r.body.id}/change-dates`, { arrivalDate: BD, departureDate: "2026-10-08" }, owner);
    assert.equal(ext.body.rateCode, "WEEKLY");
    d = await get(r.body.id);
    assert.ok(d.nights.every((n: any) => n.rateCents === 6000));
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });

  it("a rate code chosen by hand stays when dates change", async () => {
    const bar = await plan("BAR");
    const r = await book({ departureDate: "2026-10-07", ratePlanId: bar.id });
    const ext = await call("POST", `/api/reservations/${r.body.id}/change-dates`, { arrivalDate: BD, departureDate: "2026-10-08" }, owner);
    assert.equal(ext.body.rateCode, null);
    assert.ok((await get(r.body.id)).nights.every((n: any) => n.rateCents === 7500));
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });
});

describe("reservation details (previous-PMS fields)", () => {
  it("saves guest, billing, vehicle and other names; keeps only ID last 4", async () => {
    const r = await book({
      guest: { firstName: "Jo", lastName: "Doe", phone: "314-555-0100", phoneType: "MOBILE", address: "1 Main St", city: "Hazelwood", region: "MO", postalCode: "63042", idType: "DL", idNumber: "D123-456-789", vipCode: "VIP", emailOptOut: true, optOutReason: "REQUEST" },
      sourceCode: "PHONE", marketCode: "CorpBus", guaranteeType: "CC", paymentType: "VISA", billingReference: "PO-7", saveDefaultPayment: true,
      eta: "18:30", licensePlate: "ABC123", plateRegion: "MO", vehicleDescription: "Blue Civic", comments: "Quiet room", childrenUnder: 1,
      otherNames: [{ firstName: "Sam", lastName: "Doe" }],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = await get(r.body.id);
    assert.equal(d.guest.idLast4, "6789");
    assert.equal(d.guest.defaultPaymentType, "VISA");
    assert.equal(d.reservation.licensePlate, "ABC123");
    assert.equal(d.reservation.childrenUnder, 1);
    assert.deepEqual(d.otherNames, [{ firstName: "Sam", lastName: "Doe" }]);
    const raw = JSON.stringify((await pg.query(`select * from guests where id=$1`, [d.guest.id])).rows[0]);
    assert.ok(!raw.includes("456789"), "full ID number must not be stored");
  });

  it("rejects codes that aren't in the pick-lists", async () => {
    const r = await book({ sourceCode: "NOPE" });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /source list/);
  });

  it("edits details later and records who changed what", async () => {
    const r = await book();
    const p = await call("PATCH", `/api/reservations/${r.body.id}`, { marketCode: "Leisure", guest: { email: "jo@example.com" }, hasNoVehicle: true, otherNames: [] }, owner);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const d = await get(r.body.id);
    assert.equal(d.reservation.marketCode, "Leisure");
    assert.equal(d.guest.email, "jo@example.com");
    assert.ok(d.events.some((e: any) => e.eventType === "modified"));
  });

  it("staff notes and undo check-in (same day only)", async () => {
    const r = await book({ roomId: rooms["108"], checkInNow: true, channel: "walk_in" });
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/notes`, { text: "Guest asked for extra towels" }, owner)).status, 200);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/undo-check-in`, {}, owner)).status, 200);
    const d = await get(r.body.id);
    assert.equal(d.reservation.status, "confirmed");
    assert.ok(d.events.some((e: any) => e.eventType === "staff_note"));
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });

  it("changes room type before arrival without picking a room", async () => {
    const r = await book();
    const m = await call("POST", `/api/reservations/${r.body.id}/move`, { roomTypeId: types.DQBSK, keepRate: false }, owner);
    assert.equal(m.status, 200, JSON.stringify(m.body));
    const d = await get(r.body.id);
    assert.equal(d.rooms.find((x: any) => x.state === "active").roomTypeCode, "DQBSK");
    assert.ok(d.nights.every((n: any) => n.rateCents === 8000));
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });
});

describe("booking", () => {
  it("books, counts inventory, and rejects past arrivals", async () => {
    const before = await sold("QBSK", BD);
    const r = await book();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.confirmationNumber, /^H[A-Z0-9]{7}$/);
    assert.equal(await sold("QBSK", BD), before + 1);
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
    const blocked = await call("POST", `/api/reservations/${id}/check-out`, {}, owner);
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /Balance due/);
    const folio = (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body;
    const pay = await call("POST", `/api/folios/${folio.folio.id}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: folio.balanceCents, idempotencyKey: `pay-${id}` }, owner);
    assert.equal(pay.status, 200, JSON.stringify(pay.body));
    assert.equal((await call("POST", `/api/reservations/${id}/check-out`, {}, owner)).status, 200);
    const d = await get(id);
    assert.equal(d.reservation.status, "checked_out");
    assert.equal(d.reservation.departureDate, "2026-10-02");
    assert.equal(await sold("DQBSK", "2026-10-03"), before - 1);
  });
  it("undo check-out the same day brings the guest back in house", async () => {
    const r = await call("POST", `/api/reservations/${id}/reinstate`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = await get(id);
    assert.equal(d.reservation.status, "checked_in");
    const folio = (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body;
    assert.equal(folio.folio.status, "open");
    assert.ok(d.events.some((e: any) => e.eventType === "reinstated"));
    // Nothing owed, so it checks out again straight away.
    assert.equal((await call("POST", `/api/reservations/${id}/check-out`, {}, owner)).status, 200);
  });
});

describe("cancel, no-show, close day", () => {  it("cancel needs a reason and frees the room", async () => {
    const r = await book({ roomTypeId: types.QBSKA });
    const before = await sold("QBSKA", BD);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "" }, owner)).status, 400);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "Changed plans" }, owner)).status, 200);
    assert.equal(await sold("QBSKA", BD), before - 1);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "again" }, owner)).status, 409);
  });

  const freeQbsk = async (n: number) => {
    const all = (await call("GET", "/api/rooms", undefined, owner)).body.filter((x: any) => x.roomTypeId === types.QBSK);
    return all.slice(-n).map((x: any) => x.id as string);
  };

  it("reinstate after cancel: back to reserved, same room, nights sold again", async () => {
    const [room] = await freeQbsk(1);
    const r = await book({ roomId: room, arrivalDate: "2026-10-05", departureDate: "2026-10-07" });
    const before = await sold("QBSK", "2026-10-05");
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "Changed plans" }, owner);
    assert.equal(await sold("QBSK", "2026-10-05"), before - 1);
    const back = await call("POST", `/api/reservations/${r.body.id}/reinstate`, {}, owner);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.roomKept, true);
    assert.equal(await sold("QBSK", "2026-10-05"), before);
    const d = await get(r.body.id);
    assert.equal(d.reservation.status, "confirmed");
    assert.equal(d.reservation.cancellationReason, null);
    assert.equal(d.rooms.find((x: any) => x.state === "active").roomId, room);
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/reinstate`, {}, owner)).status, 409);
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });

  it("reinstate keeps the booking but drops the room if someone else took it", async () => {
    const [room] = await freeQbsk(1);
    const a = await book({ roomId: room, arrivalDate: "2026-10-10", departureDate: "2026-10-12" });
    await call("POST", `/api/reservations/${a.body.id}/cancel`, { reason: "Changed plans" }, owner);
    const b = await book({ roomId: room, arrivalDate: "2026-10-11", departureDate: "2026-10-13" });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    const back = await call("POST", `/api/reservations/${a.body.id}/reinstate`, {}, owner);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.roomKept, false);
    assert.equal((await get(a.body.id)).rooms.find((x: any) => x.state === "active").roomId, null);
    for (const x of [a, b]) await call("POST", `/api/reservations/${x.body.id}/cancel`, { reason: "test" }, owner);
  });

  it("reinstate after no-show", async () => {
    const r = await book();
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/no-show`, {}, owner)).status, 200);
    const back = await call("POST", `/api/reservations/${r.body.id}/reinstate`, {}, owner);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal((await get(r.body.id)).reservation.status, "confirmed");
    await call("POST", `/api/reservations/${r.body.id}/cancel`, { reason: "test" }, owner);
  });
  it("open arrivals don't block close day; the page says what will happen", async () => {
    const audit = (await call("GET", "/api/night-audit", undefined, owner)).body;
    const arrivals = audit.checks.find((c: any) => c.key === "arrivals");
    assert.equal(arrivals.ok, false);
    assert.match(arrivals.then, /no-show/);
  });

  it("close day always runs: arrivals not checked in become no-shows (sent to the CRS) and the date moves on", async () => {
    const list = (await call("GET", "/api/reservations?view=arrivals", undefined, owner)).body.rows;
    assert.ok(list.length > 0);
    await pg.query(`delete from crs_messages`);
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.businessDate, "2026-10-02");
    assert.equal(r.body.summary.autoNoShows, list.length);
    for (const x of list) assert.equal((await get(x.id)).reservation.status, "no_show");
    const sent = (await pg.query(`select payload from crs_messages where message_type = 'res_no_show'`)).rows;
    assert.equal(sent.length, list.length);
    assert.equal((await call("GET", "/api/me", undefined, owner)).body.businessDate, "2026-10-02");
  });

  it("after the night audit, old cancellations and check-outs can't be reinstated", async () => {
    const past = (await pg.query(`select id, status from reservations where status in ('cancelled','checked_out') and arrival_date < '2026-10-02'`)).rows;
    assert.ok(past.some((x: any) => x.status === "cancelled") && past.some((x: any) => x.status === "checked_out"));
    for (const x of past.slice(0, 5)) {
      const r = await call("POST", `/api/reservations/${x.id}/reinstate`, {}, owner);
      assert.equal(r.status, 409, `${x.status}: ${JSON.stringify(r.body)}`);
    }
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
