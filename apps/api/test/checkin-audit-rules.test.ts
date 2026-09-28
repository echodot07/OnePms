/**
 * Owner's rules: no check-in until half the first stay period is paid, and
 * night audit always closes the day (no-shows, stay-overs and open drawers
 * are handled by Close day itself).
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD, { checkInPaymentRule: true });
const NIGHT = 5000 + 499 + 250 + 188 + 175; // $50 custom rate + tax
let types: Record<string, string> = {};
let qbsk: string[] = [];
let n = 0;
const key = () => `rule-${++n}-${Date.now()}`;

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  qbsk = (await call("GET", "/api/rooms", undefined, owner)).body.filter((r: any) => r.roomTypeId === types.QBSK).map((r: any) => r.id);
});

const book = (body: object) => call("POST", "/api/reservations", {
  arrivalDate: BD, departureDate: "2026-10-03", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "direct", rateOverrideCents: 5000, ...body,
}, owner);
const folioOf = async (id: string) => (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body.folio.id;
const pay = async (id: string, cents: number) => {
  const r = await call("POST", `/api/folios/${await folioOf(id)}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: cents, idempotencyKey: key() }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const status = async (id: string) => (await call("GET", `/api/reservations/${id}`, undefined, owner)).body.reservation;

describe("payment before check-in (default: half)", () => {
  it("a walk-in without payment is saved but not checked in, with how much to take", async () => {
    const r = await book({ guest: { firstName: "Walk", lastName: "Unpaid" }, roomId: qbsk[0], channel: "walk_in", checkInNow: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.checkInPending.neededCents, NIGHT, "half of 2 nights with tax");
    assert.match(r.body.checkInPending.message, /Take at least \$61\.12 before check-in/);
    assert.equal((await status(r.body.id)).status, "confirmed");
  });

  it("check-in is refused until half is paid, then it works", async () => {
    const r = await book({ guest: { firstName: "Half", lastName: "Payer" }, roomId: qbsk[1] });
    const id = r.body.id;
    let ci = await call("POST", `/api/reservations/${id}/check-in`, {}, owner);
    assert.equal(ci.status, 409);
    assert.equal(ci.body.paymentNeeded.neededCents, NIGHT);
    await pay(id, 3000);
    ci = await call("POST", `/api/reservations/${id}/check-in`, {}, owner);
    assert.equal(ci.status, 409);
    assert.equal(ci.body.paymentNeeded.neededCents, NIGHT - 3000, "what's already paid counts");
    await pay(id, NIGHT - 3000);
    ci = await call("POST", `/api/reservations/${id}/check-in`, {}, owner);
    assert.equal(ci.status, 200, JSON.stringify(ci.body));
  });

  it("weekly guest: only the stay up to the next payment due date counts", async () => {
    const r = await book({ guest: { firstName: "Weekly", lastName: "Guest" }, roomId: qbsk[2], departureDate: "2026-10-15", nextPaymentDue: "2026-10-08" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const ci = await call("POST", `/api/reservations/${r.body.id}/check-in`, {}, owner);
    assert.equal(ci.status, 409);
    assert.equal(ci.body.paymentNeeded.neededCents, Math.ceil((7 * NIGHT) / 2));
    assert.equal(ci.body.paymentNeeded.until, "2026-10-08");
  });

  it("the percent is a setting; 0 switches the rule off", async () => {
    assert.equal((await call("PUT", "/api/admin-settings/checkIn", { minPaymentPercent: 0 }, owner)).status, 200);
    const r = await book({ guest: { firstName: "Free", lastName: "Entry" }, roomId: qbsk[3] });
    assert.equal((await call("POST", `/api/reservations/${r.body.id}/check-in`, {}, owner)).status, 200);
  });
});

describe("night audit always closes the day", () => {
  let stayer = "";
  let noShow = "";
  it("setup: an in-house guest leaving tomorrow, an open drawer and an arrival for tomorrow", async () => {
    const r = await book({ guest: { firstName: "Stay", lastName: "Over" }, roomId: qbsk[4], departureDate: "2026-10-02", channel: "walk_in", checkInNow: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    stayer = r.body.id;
    assert.equal((await status(stayer)).status, "checked_in");
    const a = await book({ guest: { firstName: "Never", lastName: "Showed" }, arrivalDate: "2026-10-02", departureDate: "2026-10-04" });
    noShow = a.body.id;
    // Everything else from today becomes a no-show / closes normally.
    const first = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.businessDate, "2026-10-02");
    assert.equal((await call("POST", "/api/cash-shift/open", { drawerName: "Front Desk 1", openingFloatCents: 10000 }, owner)).status, 200);
  });

  it("closes anyway: stay-over kept one more night, drawer closed uncounted, arrival a no-show", async () => {
    await pg.query(`delete from crs_messages`);
    const na = (await call("GET", "/api/night-audit", undefined, owner)).body;
    for (const k of ["arrivals", "departures", "drawers"]) assert.equal(na.checks.find((c: any) => c.key === k).ok, false, k);
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.businessDate, "2026-10-03");
    assert.equal(r.body.summary.autoExtended, 1);
    assert.equal(r.body.summary.drawersAutoClosed, 1);
    assert.equal(r.body.summary.autoNoShows, 1);

    const s = await status(stayer);
    assert.equal(s.status, "checked_in");
    assert.equal(s.departureDate, "2026-10-03");
    const room = (await pg.query(`select count(*)::int n from folio_entries e join folios f on f.id = e.folio_id where f.reservation_id = $1 and e.kind = 'room' and e.stay_date = '2026-10-02'`, [stayer])).rows[0];
    assert.equal(room.n, 1, "tonight's room was posted");
    assert.equal((await status(noShow)).status, "no_show");

    const [d] = (await pg.query(`select closed_at, variance_note, counted_cash_cents from cash_shifts where drawer_name = 'Front Desk 1'`)).rows;
    assert.ok(d.closed_at);
    assert.match(d.variance_note, /not counted/);
    assert.equal(Number(d.counted_cash_cents), 10000);

    const crs = (await pg.query(`select message_type, payload from crs_messages order by created_at`)).rows;
    assert.ok(crs.some((m: any) => m.message_type === "res_no_show"));
    assert.ok(crs.some((m: any) => m.message_type === "res_modify" && m.payload.departureDate === "2026-10-03"));
  });

  it("inventory still matches the bookings", async () => {
    const mismatch = (await pg.query(`
      select i.stay_date, t.code, i.sold, count(rr.id) actual
      from room_type_inventory i join room_types t on t.id = i.room_type_id
      left join reservation_rooms rr on rr.room_type_id = i.room_type_id and rr.state = 'active'
        and rr.start_date <= i.stay_date and rr.end_date > i.stay_date
      group by i.stay_date, t.code, i.sold having i.sold <> count(rr.id)`)).rows;
    assert.deepEqual(mismatch, []);
  });
});
