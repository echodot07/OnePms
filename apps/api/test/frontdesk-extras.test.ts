/**
 * Open drawers blocking night audit, OTA rates that follow the hotel's own
 * rates, the CRS change queue, do-not-rent matching, guest search and
 * printing only some folio lines.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { ensureChannelRatePlans } from "../src/domain/channels.js";

const BD = "2026-10-01";
const { call, owner, pg, db } = await testHotel(BD);
let desk = "";
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
let qbskRoom = "";
let propertyId = "";
let n = 0;
const key = () => `fdx-${++n}-${Date.now()}`;

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  const all = (await call("GET", "/api/rooms", undefined, owner)).body;
  rooms = Object.fromEntries(all.map((r: any) => [r.number, r.id]));
  qbskRoom = all.filter((r: any) => r.roomTypeId === types.QBSK!).at(-1).id;
  const roles = (await call("GET", "/api/roles", undefined, owner)).body;
  await call("POST", "/api/users", { email: "fd@example.com", displayName: "Desk Two", roleId: roles.find((r: any) => r.name === "Front Desk").id, password: "front desk pass 2" }, owner);
  desk = (await call("POST", "/api/auth/login", { email: "fd@example.com", password: "front desk pass 2" })).cookie!;
  propertyId = (await pg.query(`select id from properties where code='WELHAZ'`)).rows[0].id;
});

const book = async (guest: object, body: object = {}, who = owner) => call("POST", "/api/reservations", {
  guest, arrivalDate: BD, departureDate: "2026-10-03", roomTypeId: types.QBSK!, adults: 1, children: 0, channel: "direct", ...body,
}, who);

describe("an open drawer blocking night audit", () => {
  it("the night auditor counts and closes someone else's drawer, then the day closes", async () => {
    assert.equal((await call("POST", "/api/cash-shift/open", { drawerName: "Front Desk 1", openingFloatCents: 10000 }, desk)).status, 200);
    const na = (await call("GET", "/api/night-audit", undefined, owner)).body;
    const drawers = na.checks.find((c: any) => c.key === "drawers");
    assert.equal(drawers.ok, false);
    const id = drawers.items[0].id;
    assert.equal((await call("GET", `/api/cash-shifts/${id}`, undefined, owner)).body.expectedCents, 10000);
    // Front desk can't close another person's drawer.
    await call("POST", "/api/cash-shift/open", { drawerName: "Back office", openingFloatCents: 0 }, owner);
    const ownerShift = (await call("GET", "/api/cash-shift", undefined, owner)).body.shift.id;
    assert.equal((await call("POST", `/api/cash-shifts/${ownerShift}/close`, { countedCashCents: 0 }, desk)).status, 403);
    assert.equal((await call("POST", `/api/cash-shifts/${ownerShift}/close`, { countedCashCents: 0 }, owner)).status, 200);
    const short = await call("POST", `/api/cash-shifts/${id}/close`, { countedCashCents: 9000 }, owner);
    assert.equal(short.status, 400, "a difference needs a note");
    const ok = await call("POST", `/api/cash-shifts/${id}/close`, { countedCashCents: 10000 }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await call("POST", `/api/cash-shifts/${id}/close`, { countedCashCents: 10000 }, owner)).status, 409);
    const [a] = (await pg.query(`select after from audit_log where action = 'cash.shift_closed' and subject_id = $1`, [id])).rows;
    assert.ok(a.after.closedForUserId, "recorded as closed for the drawer's owner");
    assert.equal((await call("GET", "/api/night-audit", undefined, owner)).body.checks.find((c: any) => c.key === "drawers").ok, true);
  });
});

describe("Expedia and Booking.com rates follow the hotel's own rates", () => {
  const plans = async () => Object.fromEntries((await call("GET", "/api/rate-plans", undefined, owner)).body.map((p: any) => [p.code, p]));
  const queued = async (type: string) => (await pg.query(`select payload from crs_messages where message_type = $1 and status = 'queued' order by created_at`, [type])).rows.map((r: any) => r.payload);

  it("adds nightly, weekly and monthly rates for each channel, linked to BAR, WEEKLY and MONTHLY", async () => {
    assert.equal(await ensureChannelRatePlans(db, propertyId), 6);
    assert.equal(await ensureChannelRatePlans(db, propertyId), 0, "running again adds nothing");
    const p = await plans();
    assert.equal(p["EXP-NIGHT"].parentCode, "BAR");
    assert.equal(p["EXP-WEEK"].parentCode, "WEEKLY");
    assert.equal(p["BKG-MONTH"].parentCode, "MONTHLY");
    assert.equal(p["EXP-WEEK"].autoSelect, false, "never picked automatically for walk-ins");
  });

  it("changing the weekly price changes both weekly OTA rates and queues them for the CRS", async () => {
    let p = await plans();
    await pg.query(`delete from crs_messages`);
    assert.equal((await call("PUT", `/api/rate-plans/${p.WEEKLY.id}/prices`, { prices: { [types.QBSK!]: 7000 } }, owner)).status, 200);
    p = await plans();
    assert.equal(p["EXP-WEEK"].prices[types.QBSK!], 7000);
    assert.equal(p["BKG-WEEK"].prices[types.QBSK!], 7000);
    const sent = (await queued("ari_rate")).map((x: any) => x.ratePlan).sort();
    assert.deepEqual(sent, ["BKG-WEEK", "EXP-WEEK", "WEEKLY"]);
    assert.equal((await queued("ari_rate")).find((x: any) => x.ratePlan === "EXP-WEEK").nightlyByRoomType.QBSK, 7000);
  });

  it("an OTA rate can be a percent above its parent", async () => {
    let p = await plans();
    assert.equal((await call("PATCH", `/api/rate-plans/${p["EXP-WEEK"].id}`, { derivedPercent: 15 }, owner)).status, 200);
    p = await plans();
    assert.equal(p["EXP-WEEK"].prices[types.QBSK!], 8050);
  });

  it("a date price on the weekly rate carries over to the OTA weekly rate", async () => {
    const p = await plans();
    assert.equal((await call("PUT", "/api/calendar/rates", { ratePlanId: p.WEEKLY.id, roomTypeIds: [types.QBSK!], from: BD, to: BD, amountCents: 8000 }, owner)).status, 200);
    const c = (await call("GET", `/api/calendar/rates?ratePlanId=${p["EXP-WEEK"].id}&from=${BD}&days=2`, undefined, owner)).body;
    const q = c.types.find((t: any) => t.code === "QBSK");
    assert.equal(q.days[0].priceCents, 9200, "8000 + 15%");
    assert.equal(q.days[1].priceCents, 8050);
    assert.equal(c.plan.parentCode, "WEEKLY");
  });

  it("a rate can't follow a rate that itself follows another", async () => {
    const p = await plans();
    const r = await call("PATCH", `/api/rate-plans/${p["BKG-WEEK"].id}`, { parentRatePlanId: p["EXP-WEEK"].id }, owner);
    assert.equal(r.status, 400);
  });

  it("typing prices on an OTA rate by hand gives it its own prices; it stops following", async () => {
    let p = await plans();
    const typed = await call("PUT", `/api/rate-plans/${p["BKG-WEEK"].id}/prices`, { prices: { [types.QBSK!]: 9999 } }, owner);
    assert.equal(typed.status, 200);
    assert.equal(typed.body.unlinkedFrom, "WEEKLY");
    p = await plans();
    assert.equal(p["BKG-WEEK"].parentCode ?? null, null);
    assert.equal(p["BKG-WEEK"].prices[types.QBSK!], 9999);
    // It kept the weekly rate's date price as its own.
    const c = (await call("GET", `/api/calendar/rates?ratePlanId=${p["BKG-WEEK"].id}&from=${BD}&days=1`, undefined, owner)).body;
    assert.equal(c.types.find((t: any) => t.code === "QBSK").days[0].priceCents, 8000);
    // The weekly rate moves; the unlinked one doesn't. The still-linked Expedia one does.
    assert.equal((await call("PUT", `/api/rate-plans/${p.WEEKLY.id}/prices`, { prices: { [types.QBSK!]: 6000 } }, owner)).status, 200);
    p = await plans();
    assert.equal(p["BKG-WEEK"].prices[types.QBSK!], 9999);
    assert.equal(p["EXP-WEEK"].prices[types.QBSK!], 6900);
    const log = (await pg.query(`select count(*)::int n from audit_log where action = 'rate_plan.unlinked'`)).rows[0];
    assert.equal(log.n, 1);
  });

  it("a date price typed on a linked OTA rate in the calendar also unlinks it", async () => {
    let p = await plans();
    const cal = await call("PUT", "/api/calendar/rates", { ratePlanId: p["EXP-WEEK"].id, roomTypeIds: [types.QBSK!], from: BD, to: BD, amountCents: 5000 }, owner);
    assert.equal(cal.status, 200);
    assert.equal(cal.body.unlinkedFrom, "WEEKLY");
    p = await plans();
    assert.equal(p["EXP-WEEK"].parentCode ?? null, null);
    assert.equal(p["EXP-WEEK"].prices[types.QBSK!], 6900, "kept today's standard price (6000 + 15%)");
    const c = (await call("GET", `/api/calendar/rates?ratePlanId=${p["EXP-WEEK"].id}&from=${BD}&days=2`, undefined, owner)).body;
    const q = c.types.find((t: any) => t.code === "QBSK");
    assert.equal(q.days[0].priceCents, 5000);
    assert.equal(q.days[1].priceCents, 6900);
  });
});

describe("room blocks go to the CRS queue; the CRS shows as offline", () => {
  it("queues availability when a room is blocked and unblocked", async () => {
    await pg.query(`delete from crs_messages`);
    const room = rooms["120"];
    assert.equal((await call("PATCH", `/api/rooms/${room}/status`, { serviceStatus: "out_of_order", reason: "Leak", until: "2026-10-05" }, owner)).status, 200);
    assert.equal((await call("PATCH", `/api/rooms/${room}/status`, { serviceStatus: "in_service", reason: "Fixed" }, owner)).status, 200);
    const msgs = (await pg.query(`select payload from crs_messages where message_type = 'ari_avail' order by created_at`)).rows.map((r: any) => r.payload);
    assert.deepEqual(msgs.map((m: any) => m.change), ["blocked", "unblocked"]);
    assert.equal(msgs[0].room, "120");
    const st = (await call("GET", "/api/crs/status", undefined, desk)).body;
    assert.equal(st.connected, false);
    assert.equal(st.status, "offline");
    assert.equal(st.waiting, 2);
  });
});

describe("do not rent", () => {
  let flagged = "";
  it("needs a reason", async () => {
    flagged = (await call("POST", "/api/guests", { firstName: "Rex", lastName: "Banned", email: "rex@example.com", phone: "314-555-0199", dateOfBirth: "1980-01-02" }, owner)).body.id;
    assert.equal((await call("PATCH", `/api/guests/${flagged}`, { isDoNotRent: true }, owner)).status, 400);
    assert.equal((await call("PATCH", `/api/guests/${flagged}`, { isDoNotRent: true, doNotRentReason: "Damaged room 104" }, owner)).status, 200);
    assert.equal((await call("PATCH", `/api/guests/${flagged}`, { isDoNotRent: false }, desk)).status, 403);
  });

  it("a return guest under a new profile is caught by email or phone; only a manager can allow it", async () => {
    const r = await book({ firstName: "R", lastName: "Other", email: "REX@example.com" }, {}, desk);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /Rex Banned is on the do-not-rent list: Damaged room 104 \(matched on email\)/);
    assert.equal(r.body.canOverride, false);
    assert.equal(r.body.dnrMatches[0].strength, "strong");
    assert.equal((await book({ firstName: "R", lastName: "Other", email: "rex@example.com" }, { dnrAcknowledged: true }, desk)).status, 403);
    const byPhone = await book({ firstName: "Rx", lastName: "B", phone: "(314) 555-0199" }, {}, owner);
    assert.equal(byPhone.status, 409);
    assert.equal(byPhone.body.canOverride, true, "the owner may allow it");
    assert.equal((await book({ firstName: "Rx", lastName: "B", phone: "(314) 555-0199" }, { dnrAcknowledged: true }, owner)).status, 200);
  });

  it("the same name alone asks staff to confirm it's someone else", async () => {
    const r = await book({ firstName: "rex", lastName: "banned" }, {}, desk);
    assert.equal(r.status, 409);
    assert.equal(r.body.dnrMatches[0].strength, "name");
    assert.equal(r.body.canOverride, true);
    assert.equal((await book({ firstName: "rex", lastName: "banned" }, { dnrAcknowledged: true }, desk)).status, 200);
  });

  it("the check tool finds matches before saving", async () => {
    const c = (await call("GET", "/api/guests/dnr-check?firstName=Rex&lastName=Banned&dateOfBirth=1980-01-02", undefined, desk)).body;
    assert.equal(c.matches[0].matchedOn[0], "name and date of birth");
    assert.equal(c.canOverride, false);
  });

  it("checking in a guest whose own profile is do-not-rent is stopped with the reason", async () => {
    const booked = await book({ firstName: "Nora", lastName: "Later" }, { roomId: qbskRoom });
    assert.equal(booked.status, 200, JSON.stringify(booked.body));
    const other = booked.body.id;
    const [res] = (await pg.query(`select primary_guest_id from reservations where id = $1`, [other])).rows;
    await pg.query(`update guests set is_do_not_rent = true, do_not_rent_reason = 'Unpaid balance' where id = $1`, [res.primary_guest_id]);
    const r = await call("POST", `/api/reservations/${other}/check-in`, { allowDirty: true }, owner);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /do-not-rent list: Unpaid balance/);
  });
});

describe("guest search", () => {
  it("shows nobody until you search; finds by last name, first name or confirmation", async () => {
    assert.deepEqual((await call("GET", "/api/guests", undefined, owner)).body, []);
    const r = await book({ firstName: "Search", lastName: "Findme" });
    const conf = r.body.confirmationNumber;
    assert.equal((await call("GET", "/api/guests?lastName=findm", undefined, owner)).body[0].lastName, "Findme");
    assert.equal((await call("GET", "/api/guests?firstName=sear&lastName=find", undefined, owner)).body.length, 1);
    assert.equal((await call("GET", `/api/guests?conf=${conf}`, undefined, owner)).body[0].firstName, "Search");
    assert.ok((await call("GET", "/api/guests?filter=do_not_rent", undefined, owner)).body.length >= 1);
    const rs = (await call("GET", `/api/reservation-search?conf=${conf}`, undefined, owner)).body.rows[0];
    assert.ok(rs.guestId);
  });
});

describe("print folio: only the lines ticked", () => {
  it("leaves out unticked lines and totals what's printed", async () => {
    const r = (await book({ firstName: "Print", lastName: "Some" })).body;
    const f = (await call("GET", `/api/reservations/${r.id}/folio`, undefined, owner)).body;
    const code = f.chargeCodes[0].code;
    await call("POST", `/api/folios/${f.folio.id}/charges`, { code, amountCents: 1234, description: "Keep this line", idempotencyKey: key() }, owner);
    await call("POST", `/api/folios/${f.folio.id}/charges`, { code, amountCents: 999, description: "Leave this out", idempotencyKey: key() }, owner);
    const entries = (await call("GET", `/api/reservations/${r.id}/folio`, undefined, owner)).body.entries;
    const out = entries.find((e: any) => e.description === "Leave this out").id;
    const all = (await call("GET", `/api/reservations/${r.id}/folio/print`, undefined, owner)).body as string;
    assert.match(all, /Leave this out/);
    const some = (await call("GET", `/api/reservations/${r.id}/folio/print?exclude=${out}`, undefined, owner)).body as string;
    assert.match(some, /Keep this line/);
    assert.doesNotMatch(some, /Leave this out/);
  });
});
