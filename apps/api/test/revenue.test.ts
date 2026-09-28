/**
 * Revenue management: rule math (bands, pace, last minute, floor/ceiling,
 * rounding), suggestions follow occupancy, accepting writes nightly prices
 * and queues them for SHR, permissions.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { roundPrice, suggest } from "../src/routes/revenue.js";
import { ADMIN_SECTIONS } from "../src/domain/adminSettings.js";

const { call, owner, pg } = await testHotel("2026-10-01");
const rules: any = ADMIN_SECTIONS.revenue.defaults;

describe("Revenue management", () => {
  it("rules: bands, pace, last minute, floor, ceiling, rounding", () => {
    assert.equal(roundPrice(12345, "whole"), 12300);
    assert.equal(roundPrice(12345, "99"), 12299);
    assert.equal(suggest(10000, { occupancy: 90, pickup: 0, daysOut: 20 }, rules).cents, 12000, "85%+ band: +20%");
    assert.equal(suggest(10000, { occupancy: 90, pickup: 5, daysOut: 20 }, rules).cents, 12600, "pace +5%");
    assert.equal(suggest(10000, { occupancy: 10, pickup: 0, daysOut: 1 }, rules).cents, 8100, "−10% band, −10% last minute");
    assert.equal(suggest(10000, { occupancy: 10, pickup: 0, daysOut: 1 }, rules, 9000).cents, 9000, "floor");
    assert.equal(suggest(10000, { occupancy: 99, pickup: 0, daysOut: 20 }, rules, undefined, 11000).cents, 11000, "ceiling");
    assert.match(suggest(10000, { occupancy: 99, pickup: 9, daysOut: 20 }, rules).reasons.join(" | "), /99% full → \+30%.*new bookings/);
  });

  it("suggestions follow how full the hotel is; accept writes the night's price and tells SHR", async () => {
    const empty = await call("GET", "/api/revenue/suggestions?days=14", undefined, owner);
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    const day = empty.body.days.find((d: any) => d.date === "2026-10-10");
    assert.equal(day.occupancy, 0);
    const t = day.types.find((x: any) => x.currentCents);
    assert.ok(t.suggestedCents < t.currentCents, "empty hotel → lower price");
    const queued = async () => (await pg.query(`select count(*)::int n from crs_messages where message_type = 'ari_rate'`)).rows[0].n;
    const q0 = await queued();
    const r = await call("POST", "/api/revenue/apply", { items: [{ date: "2026-10-10", roomTypeId: t.roomTypeId, amountCents: t.suggestedCents }] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [row] = (await pg.query(`select d.amount_cents from daily_rates d join rate_plans p on p.id = d.rate_plan_id where p.code = 'BAR' and d.room_type_id = $1 and d.stay_date = '2026-10-10'`, [t.roomTypeId])).rows;
    assert.equal(Number(row.amount_cents), t.suggestedCents);
    assert.ok((await queued()) > q0 || (await pg.query(`select count(*)::int n from crs_messages where message_type = 'ari_rate' and status = 'queued'`)).rows[0].n > 0, "rate update queued for SHR");
    const after = (await call("GET", "/api/revenue/suggestions?days=14", undefined, owner)).body.days.find((d: any) => d.date === "2026-10-10").types.find((x: any) => x.roomTypeId === t.roomTypeId);
    assert.equal(after.currentCents, t.suggestedCents);
    assert.equal(after.show, false, "already at the suggestion");
  });

  it("settings are editable; past nights refused", async () => {
    const put = await call("PUT", "/api/admin-settings/revenue", { ...rules, minChangePercent: 0, rounding: "99" }, owner);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const s = (await call("GET", "/api/revenue/suggestions?days=7", undefined, owner)).body;
    assert.equal(s.rules.rounding, "99");
    assert.ok(s.days[0].types.every((t: any) => t.suggestedCents == null || t.suggestedCents % 100 === 99));
    const t = s.days[0].types.find((x: any) => x.currentCents);
    assert.equal((await call("POST", "/api/revenue/apply", { items: [{ date: "2026-09-01", roomTypeId: t.roomTypeId, amountCents: 10000 }] }, owner)).status, 400);
  });
});
