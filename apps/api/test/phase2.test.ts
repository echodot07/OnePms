import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { isDue, localNow, resetAutoCloseTimers, runAutoClose } from "../src/scheduler.js";
import { checkRow, fixNameCase, mapStatus, parseCsv, parseDate, parseMoney, readableReportColumns, splitConfirmation, suggestMapping, suggestValue } from "../src/domain/importer.js";

const BD = "2026-10-01";

describe("guests page", async () => {
  const { call, owner } = await testHotel(BD);
  let types: Record<string, string> = {};
  before(async () => { types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id])); });

  it("creates, searches, and shows stay history with totals", async () => {
    const g = await call("POST", "/api/guests", { firstName: "Ana", lastName: "Lopez", email: "ana@example.com", phone: "314-555-0111", idNumber: "X99-887766" }, owner);
    assert.equal(g.status, 200, JSON.stringify(g.body));
    assert.equal(g.body.idLast4, "7766");
    await call("POST", "/api/reservations", { guest: { id: g.body.id }, arrivalDate: BD, departureDate: "2026-10-03", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    const list = (await call("GET", "/api/guests?q=lopez", undefined, owner)).body;
    assert.equal(list[0].lastName, "Lopez");
    const p = (await call("GET", `/api/guests/${g.body.id}`, undefined, owner)).body;
    assert.equal(p.reservations.length, 1);
    assert.equal(p.totals.stays, 0, "a future booking isn't a stay yet");
  });

  it("do-not-rent needs a reason and blocks booking", async () => {
    const g = (await call("GET", "/api/guests?q=lopez", undefined, owner)).body[0];
    assert.equal((await call("PATCH", `/api/guests/${g.id}`, { isDoNotRent: true }, owner)).status, 400);
    assert.equal((await call("PATCH", `/api/guests/${g.id}`, { isDoNotRent: true, doNotRentReason: "Damage" }, owner)).status, 200);
    const r = await call("POST", "/api/reservations", { guest: { id: g.id }, arrivalDate: BD, departureDate: "2026-10-02", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    assert.equal(r.status, 409);
    assert.equal((await call("GET", "/api/guests?filter=do_not_rent", undefined, owner)).body.length, 1);
  });
});

describe("availability and rates calendars", async () => {
  const { call, owner } = await testHotel(BD);
  let types: Record<string, string> = {};
  let bar = "";
  before(async () => {
    types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    bar = (await call("GET", "/api/rate-plans", undefined, owner)).body.find((p: any) => p.code === "BAR").id;
  });
  const book = (over: object = {}) => call("POST", "/api/reservations", {
    guest: { firstName: "Cal", lastName: "Guest" }, arrivalDate: "2026-10-10", departureDate: "2026-10-12", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone", ...over,
  }, owner);

  it("grid shows rooms left per type per night", async () => {
    await book();
    const g = (await call("GET", "/api/calendar/availability?from=2026-10-10&days=3", undefined, owner)).body;
    const q = g.types.find((t: any) => t.code === "QBSK");
    assert.deepEqual(q.days.map((d: any) => d.available), [46, 46, 47]);
    assert.equal(q.days[0].barCents, 7500);
  });

  it("weekend price for Fri/Sat only; quote uses it", async () => {
    // 2026-10-16 is a Friday.
    const r = await call("PUT", "/api/calendar/rates", { ratePlanId: bar, roomTypeIds: [types.QBSK], from: "2026-10-12", to: "2026-10-18", weekdays: [5, 6], amountCents: 9500 }, owner);
    assert.equal(r.status, 200);
    assert.equal(r.body.days, 2);
    const q = (await call("GET", "/api/availability?arrival=2026-10-15&departure=2026-10-18", undefined, owner)).body.types.find((t: any) => t.code === "QBSK");
    assert.equal(q.quote.roomCents, 7500 + 9500 + 9500);
    const cal = (await call("GET", `/api/calendar/rates?from=2026-10-15&days=3&ratePlanId=${bar}`, undefined, owner)).body;
    assert.deepEqual(cal.types.find((t: any) => t.code === "QBSK").days.map((d: any) => d.isOverride), [false, true, true]);
    // Back to standard.
    await call("PUT", "/api/calendar/rates", { ratePlanId: bar, roomTypeIds: [types.QBSK], from: "2026-10-16", to: "2026-10-17", amountCents: null }, owner);
    const q2 = (await call("GET", "/api/availability?arrival=2026-10-15&departure=2026-10-18", undefined, owner)).body.types.find((t: any) => t.code === "QBSK");
    assert.equal(q2.quote.roomCents, 22500);
  });

  it("stop-sell and min stay block booking unless a manager overrides", async () => {
    await call("PUT", "/api/calendar/restrictions", { roomTypeIds: [types.QBSK], ratePlanId: null, from: "2026-10-20", to: "2026-10-20", minStay: 3, closedToArrival: false, closedToDeparture: false, stopSell: false }, owner);
    await call("PUT", "/api/calendar/restrictions", { roomTypeIds: [types.DQBSK], ratePlanId: null, from: "2026-10-20", to: "2026-10-21", minStay: null, closedToArrival: false, closedToDeparture: false, stopSell: true }, owner);
    const q = (await call("GET", "/api/availability?arrival=2026-10-20&departure=2026-10-22", undefined, owner)).body.types;
    assert.match(q.find((t: any) => t.code === "QBSK").restrictions[0], /Minimum stay is 3/);
    assert.match(q.find((t: any) => t.code === "DQBSK").restrictions[0], /Stop-sell/);
    const blocked = await book({ arrivalDate: "2026-10-20", departureDate: "2026-10-22" });
    assert.equal(blocked.status, 409);
    assert.equal((await book({ arrivalDate: "2026-10-20", departureDate: "2026-10-22", overrideRestrictions: true })).status, 200);
    assert.equal((await book({ arrivalDate: "2026-10-20", departureDate: "2026-10-23" })).status, 200, "3 nights is fine");
    // Clearing
    await call("PUT", "/api/calendar/restrictions", { roomTypeIds: [types.QBSK], ratePlanId: null, from: "2026-10-20", to: "2026-10-20", minStay: null, closedToArrival: false, closedToDeparture: false, stopSell: false }, owner);
    assert.equal((await book({ arrivalDate: "2026-10-20", departureDate: "2026-10-21" })).status, 200);
  });

  it("room chart shows stays and unassigned bookings", async () => {
    const c = (await call("GET", "/api/calendar/room-chart?from=2026-10-10&days=5", undefined, owner)).body;
    assert.equal(c.rooms.length, 72);
    assert.ok(c.unassigned.length >= 1);
  });
});

describe("automatic close day", async () => {
  const h = await testHotel(BD);
  const { call, owner, db } = h;

  it("knows when it's due (hotel time)", () => {
    assert.deepEqual(localNow(new Date("2026-10-02T08:30:00Z"), "America/Chicago"), { date: "2026-10-02", time: "03:30" });
    assert.equal(isDue(BD, { date: "2026-10-02", time: "02:59" }, "03:00"), false);
    assert.equal(isDue(BD, { date: "2026-10-02", time: "03:00" }, "03:00"), true);
    assert.equal(isDue(BD, { date: "2026-10-01", time: "23:00" }, "03:00"), false);
    assert.equal(isDue(BD, { date: "2026-10-03", time: "01:00" }, "03:00"), true, "a whole day behind");
  });

  it("does nothing while switched off", async () => {
    const r = await runAutoClose({ db }, new Date("2026-10-02T09:00:00Z"));
    assert.deepEqual(r, []);
  });

  it("never blocked: a late arrival becomes a no-show and the day closes", async () => {
    await call("PATCH", "/api/property", { autoCloseEnabled: true }, owner);
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const res = await call("POST", "/api/reservations", { guest: { firstName: "Late", lastName: "Arrival" }, arrivalDate: BD, departureDate: "2026-10-02", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    resetAutoCloseTimers();
    const r = await runAutoClose({ db }, new Date("2026-10-02T09:00:00Z"));
    assert.match(r[0]!.result, /closed 2026-10-01/);
    assert.equal((await call("GET", `/api/reservations/${res.body.id}`, undefined, owner)).body.reservation.status, "no_show");
    const n = (await call("GET", "/api/notifications", undefined, owner)).body;
    assert.ok(n.rows.some((x: any) => /closed automatically/.test(x.title) && /1 no-shows/.test(x.body)));
    assert.equal((await call("GET", "/api/me", undefined, owner)).body.businessDate, "2026-10-02");
    const audit = (await call("GET", "/api/night-audit", undefined, owner)).body;
    assert.equal(audit.history[0].status, "completed");
    assert.equal(audit.history[0].mode, "automatic");
  });

  it("auto no-show setting lets it close by itself", async () => {
    await call("PATCH", "/api/property", { autoNoShow: true }, owner);
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const res = await call("POST", "/api/reservations", { guest: { firstName: "Never", lastName: "Came" }, arrivalDate: "2026-10-02", departureDate: "2026-10-03", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    resetAutoCloseTimers();
    const r = await runAutoClose({ db }, new Date("2026-10-03T09:00:00Z"));
    assert.match(r[0]!.result, /closed 2026-10-02/);
    assert.equal((await call("GET", `/api/reservations/${res.body.id}`, undefined, owner)).body.reservation.status, "no_show");
  });

  it("runs only once per day", async () => {
    resetAutoCloseTimers();
    const r = await runAutoClose({ db }, new Date("2026-10-03T10:00:00Z"));
    assert.deepEqual(r, []);
  });
});

describe("PMS import: parsing", () => {
  it("reads quoted CSV with commas, quotes and line breaks", () => {
    const { headers, rows } = parseCsv('﻿Conf #,Guest Name,Notes\r\n123,"Doe, Jane","Said ""hi""\nthen left"\r\n');
    assert.deepEqual(headers, ["Conf #", "Guest Name", "Notes"]);
    assert.equal(rows[0]!["Guest Name"], "Doe, Jane");
    assert.equal(rows[0]!.Notes, 'Said "hi"\nthen left');
  });
  it("understands previous-PMS dates, money and statuses", () => {
    assert.equal(parseDate("Friday 9/25/2026"), "2026-09-25");
    assert.equal(parseDate("10/2/26"), "2026-10-02");
    assert.equal(parseDate("2/30/2026"), null);
    assert.equal(parseDate("25/09/2026", "DMY"), "2026-09-25");
    assert.equal(parseMoney("$1,234.56"), 123456);
    assert.equal(parseMoney("(12.00)"), -1200);
    assert.equal(mapStatus("In House"), "checked_in");
    assert.equal(mapStatus("Reserved"), "confirmed");
    assert.equal(mapStatus("Cancelled"), "cancelled");
  });
  it("guesses column matches", () => {
    const m = suggestMapping("reservations", ["Conf #", "Last Name", "First Name", "Arrival Date", "Departure Date", "Room Type", "Room", "Rate", "Balance"]);
    assert.equal(m.confirmation, "Conf #");
    assert.equal(m.arrival, "Arrival Date");
    assert.equal(m.roomType, "Room Type");
    assert.equal(m.room, "Room");
  });
  it("reads the previous PMS's two-line confirmation, name case and codes", () => {
    assert.deepEqual(splitConfirmation("PMS 30684\nMSICI L7HZ8LM77R/1"), { confirmation: "30684", crs: "L7HZ8LM77R" });
    assert.deepEqual(splitConfirmation("J1001"), { confirmation: "J1001", crs: null });
    assert.equal(fixNameCase("JHONATHAN cleoplis"), "Jhonathan Cleoplis");
    assert.equal(fixNameCase("CYRTTIS FLEMMING JR"), "Cyrttis Flemming Jr");
    assert.equal(fixNameCase("McDonald o'neil-smith III"), "McDonald O'Neil-Smith III");
    const pay = [{ code: "VISA", name: "Visa" }, { code: "MC", name: "Mastercard" }, { code: "CASH", name: "Cash" }];
    assert.equal(suggestValue("MSTR", pay), "MC");
    assert.equal(suggestValue("Cash", pay), "CASH");
    assert.equal(suggestValue("Booking", [{ code: "BOOKING", name: "Booking.com" }]), "BOOKING");
    assert.equal(suggestValue("MBAR", [{ code: "BAR", name: "Nightly" }]), "");
  });
  it("treats a Rate column full of codes as the rate code", () => {
    const m = suggestMapping("reservations", ["Confirmation", "Rate", "Corporate Profile", "Pay By", "Folio #", "License Plate #", "Exempt"], [{ Rate: "MBAR" }, { Rate: "EXPEC7" }]);
    assert.equal(m.rateCode, "Rate");
    assert.equal(m.rate, undefined);
    assert.equal(m.source, "Corporate Profile");
    assert.equal(m.paymentType, "Pay By");
    assert.equal(m.jonasFolio, "Folio #");
    assert.equal(m.licensePlate, "License Plate #");
    assert.equal(m.taxExempt, "Exempt");
  });

  it("reads the previous PMS's printed Guest Name List saved as CSV (text-box column names)", () => {
    const csv = [
      "HotelName,textBox3,arrDateCaptionTextBox,guestNameCaptionTextBox,adultsCaptionTextBox,ratePlanCaptionTextBox,guestStatusCaptionTextBox,roomTypeCaptionTextBox,roomCaptionTextBox,confirmationCaptionTextBox,depDateCaptionTextBox,arrDateDataTextBox,depDateDataTextBox,guestNameDataTextBox,adultsDataTextBox,ratePlanDataTextBox,guestStatusDataTextBox,roomTypeDataTextBox,roomDataTextBox,confirmationDataTextBox,textBox21,txtAutotag,TxtdataAutoTagNumber",
      'Test Hotel,Total Stays,Arrive,Guest Name,Ad/CO/CU,Current Rate Code,Status,Rm Type,Room #,Conf #,Depart,9/25/2026,10/5/2026,"DOE, JANE",2 / 1 / 0,MBAR,In-House,QBSK,206,50002,314-555-0100,License Plate #,ABC123',
      'Test Hotel,Total Stays,Arrive,Guest Name,Ad/CO/CU,Current Rate Code,Status,Rm Type,Room #,Conf #,Depart,9/30/2026,10/2/2026,"ROE, RITA",1 / 0 / 0,WBAR,Due-Out,QBSK,105,50003,314-555-0101,License Plate #,',
    ].join("\r\n");
    const p = parseCsv(csv);
    const { headers, rows } = readableReportColumns(p.headers, p.rows);
    assert.deepEqual(headers, ["Arrive", "Depart", "Guest Name", "Ad/CO/CU", "Current Rate Code", "Status", "Rm Type", "Room #", "Conf #", "Phone Number", "License Plate #"]);
    const m = suggestMapping("reservations", headers, rows);
    assert.deepEqual(m, { confirmation: "Conf #", fullName: "Guest Name", phone: "Phone Number", arrival: "Arrive", departure: "Depart", roomType: "Rm Type", room: "Room #", status: "Status", adults: "Ad/CO/CU", rateCode: "Current Rate Code", licensePlate: "License Plate #" });
    const r = checkRow("reservations", rows[0]!, m, { dateOrder: "MDY", roomTypeCodes: new Set(["QBSK"]), roomNumbers: new Set(["206", "105"]), businessDate: "2026-10-01", fixNameCase: true });
    assert.deepEqual(r.errors, []);
    assert.equal((r.value as any).adults, 2);
    assert.equal((r.value as any).children, 1);
    assert.equal((r.value as any).guest.lastName, "Doe");
    assert.equal(mapStatus("Due-Out"), "checked_in");
    // Ordinary CSV files are left as they are.
    assert.deepEqual(readableReportColumns(["Conf #", "Name"], [{ "Conf #": "1", Name: "A" }]).headers, ["Conf #", "Name"]);
  });
});

describe("PMS import: in-house list export", async () => {
  const { call, owner, pg } = await testHotel(BD);
  // Same layout as the previous PMS's in-house report (made-up guests).
  const csv = [
    "Confirmation,Last Name,First Name,Priority,Arrival,Departure,Pay Due,Hold,Pay By,Room,Room Type,Status,Folio #,Corp. Id,Corporate Profile,Group Code,Rate,License Plate #,Exempt",
    '"PMS 50001\nMSICI TESTAAAA01/1",SMITH,JOHN,,8/1/2026,10/20/2026,10/20/2026,CC,MSTR,302,DQBSK,In-House,50009,00001,Walk in ,,MBAR,ABC123,TRUE',
    '"PMS 50002\nMSICI TESTAAAA02/1",doe,jane marie,,9/25/2026,10/5/2026,10/5/2026,CC,VISA,206,QBSK,In-House,50010,00003,expedia ,,EXPEC7,,TRUE',
    '"PMS 50001\nMSICI TESTAAAA01/1",Roe,Rita,,8/1/2026,10/20/2026,10/20/2026,CC,,302,DQBSK,In-House,0,,,,MBAR,,FALSE',
    '"PMS 50003\nMSICI TESTAAAA03/1",Poe,Pat,,9/20/2026,10/10/2026,10/10/2026,CC,Cash,105,QBSK,In-House,50011,00001,Walk in ,,WBAR,,FALSE',
  ].join("\r\n");
  let id = "";

  it("suggests columns and previous-PMS code matches", async () => {
    const r = await call("POST", "/api/imports", { entity: "reservations", fileName: "inhouse.csv", content: csv }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.id;
    assert.equal(r.body.mapping.rateCode, "Rate");
    const b = (await call("GET", `/api/imports/${id}`, undefined, owner)).body;
    const pay = b.codes.find((c: any) => c.field === "paymentType");
    assert.deepEqual(Object.fromEntries(pay.values.map((v: any) => [v.raw, v.choice])), { MSTR: "MC", VISA: "VISA", Cash: "CASH" });
    const src = b.codes.find((c: any) => c.field === "source");
    assert.deepEqual(Object.fromEntries(src.values.map((v: any) => [v.raw, v.choice])), { "Walk in": "WALKIN", expedia: "EXPEDIA" });
  });

  it("checks: sharer, missing price, tax-exempt mismatch, no-balance warning", async () => {
    const { rows: [t] } = await pg.query(`select id from room_types where code = 'DQBSK'`);
    await pg.query(`insert into rate_plan_prices (rate_plan_id, room_type_id, nightly_cents) select id, $1, 5000 from rate_plans where code = 'MONTHLY'`, [t.id]);
    const b = (await call("GET", `/api/imports/${id}`, undefined, owner)).body;
    const r = await call("POST", `/api/imports/${id}/check`, { mapping: b.batch.mapping, valueMap: { rateCode: { MBAR: "MONTHLY", EXPEC7: "BAR" } } }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.counts, { mapped: 3, error: 1 });
    const rows = (await call("GET", `/api/imports/${id}`, undefined, owner)).body;
    const note = (n: number) => rows.rows.find((x: any) => x.rowNumber === n).errors.join(" | ");
    assert.match(note(2), /Price: MONTHLY \$50\.00/);
    assert.match(note(3), /Previous PMS says tax-exempt, but tonight is night 7/);
    assert.match(note(4), /Extra guest on 50001/);
    assert.match(note(5), /WEEKLY has no price for QBSK/);
    assert.equal(rows.batch.sourceTotals.warnings.length, 2);
  });

  it("imports with the SHR number, matched codes and the sharer", async () => {
    const r = await call("POST", `/api/imports/${id}/commit`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.imported, 3);
    const { rows: [res] } = await pg.query(`select * from reservations where legacy_confirmation = '50001'`);
    assert.equal(res.crs_confirmation, "TESTAAAA01");
    assert.equal(res.channel, "walk_in");
    assert.equal(res.payment_type, "MC");
    assert.equal(res.guarantee_type, "CC");
    assert.equal(res.license_plate, "ABC123");
    assert.equal(res.adults, 2);
    const occ = await pg.query(`select g.first_name, g.last_name, o.role from reservation_occupants o join guests g on g.id = o.guest_id where o.reservation_id = $1 order by o.role desc`, [res.id]);
    assert.deepEqual(occ.rows.map((x: any) => `${x.first_name} ${x.last_name} ${x.role}`), ["John Smith primary", "Rita Roe occupant"]);
    const nights = await pg.query(`select n.amount_cents from reservation_nightly_rates n join reservation_rooms rr on rr.id = n.reservation_room_id where rr.reservation_id = $1`, [res.id]);
    assert.equal(nights.rows.length, 19, "Oct 1–19 only; the previous PMS already charged the earlier nights");
    assert.ok(nights.rows.every((n: any) => n.amount_cents === 5000));
    const { rows: [ota] } = await pg.query(`select channel, source_code from reservations where legacy_confirmation = '50002'`);
    assert.deepEqual(ota, { channel: "expedia", source_code: "EXPEDIA" });
  });
});

describe("PMS import: end to end", async () => {
  const { call, owner, pg } = await testHotel(BD);
  const csv = [
    "Conf #,Last Name,First Name,Email,Arrival,Departure,Room Type,Room,Status,Adults,Rate,Balance",
    "J1001,Smith,John,john@example.com,10/1/2026,10/5/2026,QBSK,105,In House,1,$60.00,$120.00",
    "J1002,Lee,Kim,,10/3/2026,10/6/2026,DQBSK,,Reserved,2,,",
    "J1003,Old,Stay,,9/1/2026,9/3/2026,QBSK,,Checked Out,1,,",
    "J1004,Bad,Type,,10/3/2026,10/4/2026,KING,,Reserved,1,,",
    "J1005,Taken,Room,,10/1/2026,10/3/2026,QBSK,105,In House,1,$60.00,",
  ].join("\r\n");
  let id = "";

  it("uploads, keeps the file and suggests matches", async () => {
    const r = await call("POST", "/api/imports", { entity: "reservations", fileName: "jonas-res.csv", content: csv }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.id;
    assert.equal(r.body.rows, 5);
    assert.equal(r.body.mapping.confirmation, "Conf #");
  });

  it("check finds problems without creating anything", async () => {
    const batch = (await call("GET", `/api/imports/${id}`, undefined, owner)).body;
    const r = await call("POST", `/api/imports/${id}/check`, { mapping: batch.batch.mapping, dateOrder: "MDY" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.counts, { mapped: 3, skipped: 1, error: 1 });
    assert.equal(r.body.balanceCentsToImport, 12000);
    assert.equal((await pg.query(`select count(*)::int n from reservations`)).rows[0].n, 0);
  });

  it("imports valid rows; a clash fails only that row; opening balance posted", async () => {
    const r = await call("POST", `/api/imports/${id}/commit`, {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.imported, 2);
    assert.equal(r.body.failed, 1, "J1005 wants room 105 too");
    assert.equal(r.body.balanceCents, 12000);
    const inHouse = (await call("GET", "/api/reservations?view=inhouse", undefined, owner)).body.rows;
    assert.equal(inHouse.length, 1);
    assert.equal(inHouse[0].roomNumber, "105");
    const f = (await call("GET", `/api/reservations/${inHouse[0].id}/folio`, undefined, owner)).body;
    assert.equal(f.balanceCents, 12000);
    assert.equal(f.entries[0].transactionCode, "OPEN-BAL");
    const d = (await call("GET", `/api/reservations/${inHouse[0].id}`, undefined, owner)).body;
    assert.equal(d.reservation.legacyConfirmation, "J1001");
    assert.equal(d.nights.length, 4, "future nights only... Oct 1–4 all ≥ business date");
    assert.ok(d.nights.every((n: any) => n.rateCents === 6000));
  });

  it("can't be imported twice", async () => {
    assert.equal((await call("POST", `/api/imports/${id}/commit`, {}, owner)).status, 409);
    const again = await call("POST", "/api/imports", { entity: "reservations", fileName: "again.csv", content: csv }, owner);
    const batch = (await call("GET", `/api/imports/${again.body.id}`, undefined, owner)).body;
    const r = await call("POST", `/api/imports/${again.body.id}/check`, { mapping: batch.batch.mapping }, owner);
    assert.equal(r.body.counts.mapped ?? 0, 1, "only J1005 (which failed) is still importable");
  });

  it("only the owner can import", async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    assert.ok(!roles.find((x: any) => x.name === "Manager").permissions.includes("data.import"));
    const fd = roles.find((x: any) => x.name === "Front Desk");
    await call("POST", "/api/users", { email: "fd@example.com", displayName: "FD", roleId: fd.id, password: "front desk pass 9" }, owner);
    const c = (await call("POST", "/api/auth/login", { email: "fd@example.com", password: "front desk pass 9" })).cookie!;
    assert.equal((await call("GET", "/api/imports", undefined, c)).status, 403);
  });
});
