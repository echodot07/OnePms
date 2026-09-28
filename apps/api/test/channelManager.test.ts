/**
 * Channel Manager (through SHR): channels and their rates, price comparison,
 * bookings by channel, stop-sell per channel (queued for SHR, other
 * restrictions kept), permissions.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { ensureChannelRatePlans } from "../src/domain/channels.js";

const BD = "2026-10-01";
const { call, owner, pg, db } = await testHotel(BD);
let desk: string;

before(async () => {
  const [p] = (await pg.query(`select id from properties where code='WELHAZ'`)).rows;
  await ensureChannelRatePlans(db, p.id);
  const roles = (await call("GET", "/api/roles", undefined, owner)).body;
  await call("POST", "/api/users", { email: "cm-desk@example.com", displayName: "Desk", roleId: roles.find((r: any) => r.name === "Front Desk").id, password: "front desk pass 1" }, owner);
  desk = (await call("POST", "/api/auth/login", { email: "cm-desk@example.com", password: "front desk pass 1" })).cookie!;
});

describe("Channel Manager", () => {
  it("lists the channels SHR sells to, with their rates", async () => {
    const r = await call("GET", "/api/channel-manager", undefined, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.channels.map((c: any) => c.code), ["expedia", "booking_com", "google", "shr_brand", "gds"]);
    const exp = r.body.channels.find((c: any) => c.code === "expedia");
    assert.deepEqual(exp.rates.map((x: any) => x.code), ["EXP-NIGHT", "EXP-WEEK", "EXP-MONTH"]);
    assert.equal(exp.closable, true);
    assert.equal(r.body.channels.find((c: any) => c.code === "google").closable, false);
    assert.equal(r.body.shr.crs, "SHR Windsurfer");
  });

  it("price comparison: OTA rates follow the hotel rate on every night", async () => {
    const r = (await call("GET", "/api/channel-manager?days=7", undefined, owner)).body;
    assert.equal(r.parity.days.length, 7);
    const plans = (await pg.query(`select code, derived_percent, derived_amount_cents from rate_plans where code in ('EXP-NIGHT','BKG-NIGHT')`)).rows;
    for (const d of r.parity.days) {
      const bar = d.prices["BAR"];
      assert.ok(bar > 0);
      for (const p of plans) {
        const expect = Math.max(0, Math.round((bar * (100 + Number(p.derived_percent ?? 0))) / 100) + Number(p.derived_amount_cents ?? 0));
        assert.equal(d.prices[p.code], expect, `${p.code} on ${d.date}`);
      }
    }
  });

  it("stop selling on Expedia: its rate codes only, sent to SHR; other restrictions kept; reopen", async () => {
    const [exp] = (await pg.query(`select id from rate_plans where code='EXP-NIGHT'`)).rows;
    const [type] = (await pg.query(`select id, property_id from room_types where is_active order by sort_order limit 1`)).rows;
    await pg.query(`insert into rate_restrictions (property_id, room_type_id, rate_plan_id, stay_date, min_stay) values ($1, $2, $3, '2026-10-05', 3)`, [type.property_id, type.id, exp.id]);
    const queuedBefore = (await pg.query(`select count(*)::int n from crs_messages where message_type = 'ari_restriction'`)).rows[0].n;
    const r = await call("POST", "/api/channel-manager/channels/expedia/stop-sell", { from: "2026-10-04", to: "2026-10-06", stop: true }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.rateCodes.sort(), ["EXP-MONTH", "EXP-NIGHT", "EXP-WEEK"]);
    const rows = (await pg.query(`select rp.code, rr.stay_date::text d, rr.min_stay from rate_restrictions rr join rate_plans rp on rp.id = rr.rate_plan_id where rr.stop_sell`)).rows;
    assert.ok(rows.every((x: any) => x.code.startsWith("EXP-")), "Booking.com and the hotel's own rates untouched");
    assert.deepEqual([...new Set(rows.map((x: any) => x.d))].sort(), ["2026-10-04", "2026-10-05", "2026-10-06"]);
    assert.equal(rows.find((x: any) => x.code === "EXP-NIGHT" && x.d === "2026-10-05").min_stay, 3, "minimum stay kept");
    assert.equal((await pg.query(`select count(*)::int n from crs_messages where message_type = 'ari_restriction'`)).rows[0].n - queuedBefore, 3, "one SHR restriction update per rate code");
    const view = (await call("GET", "/api/channel-manager", undefined, owner)).body;
    assert.equal(view.channels.find((c: any) => c.code === "expedia").stopSell.nights, 3);
    assert.equal(view.channels.find((c: any) => c.code === "booking_com").stopSell, null);
    assert.equal(view.parity.days.find((d: any) => d.date === "2026-10-04").stopped["EXP-NIGHT"], true);
    assert.equal(view.parity.days.find((d: any) => d.date === "2026-10-04").stopped["BKG-NIGHT"], false);
    // Reopen: stop-sell off; rows that only held the stop-sell are gone, the minimum stay stays.
    assert.equal((await call("POST", "/api/channel-manager/channels/expedia/stop-sell", { from: "2026-10-04", to: "2026-10-06", stop: false }, owner)).status, 200);
    assert.equal((await pg.query(`select count(*)::int n from rate_restrictions where stop_sell`)).rows[0].n, 0);
    assert.equal((await pg.query(`select min_stay from rate_restrictions where rate_plan_id = $1 and stay_date = '2026-10-05'`, [exp.id])).rows[0].min_stay, 3);
  });

  it("Google / brand can't be stopped on their own; past dates refused", async () => {
    assert.equal((await call("POST", "/api/channel-manager/channels/google/stop-sell", { from: "2026-10-04", to: "2026-10-05", stop: true }, owner)).status, 400);
    assert.equal((await call("POST", "/api/channel-manager/channels/expedia/stop-sell", { from: "2026-09-01", to: "2026-09-05", stop: true }, owner)).status, 400);
  });

  it("bookings by channel (last 30 days); test reservations left out", async () => {
    const [g] = (await pg.query(`insert into guests (property_id, first_name, last_name) select id, 'Ota', 'Guest' from properties where code='WELHAZ' returning id, property_id`)).rows;
    for (const [ch, test] of [["expedia", false], ["expedia", false], ["google", false], ["booking_com", true]] as const) {
      await pg.query(`insert into reservations (property_id, confirmation_number, primary_guest_id, arrival_date, departure_date, channel, is_test) values ($1, $2, $3, '2026-10-10', '2026-10-12', $4, $5)`,
        [g.property_id, `HCM${Math.random().toString(36).slice(2, 8).toUpperCase()}`, g.id, ch, test]);
    }
    const view = (await call("GET", "/api/channel-manager", undefined, owner)).body;
    const by = (c: string) => view.channels.find((x: any) => x.code === c);
    assert.equal(by("expedia").last30.booked, 2);
    assert.equal(by("expedia").last30.roomNights, 4);
    assert.equal(by("expedia").upcomingArrivals, 2);
    assert.equal(by("google").last30.booked, 1);
    assert.equal(by("booking_com").last30.booked, 0, "test reservation not counted");
    assert.equal(view.recent.length, 3);
  });

  it("permissions: front desk can look but not stop a channel", async () => {
    assert.equal((await call("GET", "/api/channel-manager", undefined, desk)).status, 200);
    assert.equal((await call("POST", "/api/channel-manager/channels/expedia/stop-sell", { from: "2026-10-04", to: "2026-10-05", stop: true }, desk)).status, 403);
  });
});
