/**
 * Every 5 minutes OnePMS compares what SHR should have (rooms to sell,
 * prices, restrictions) with what it last queued, and queues any difference,
 * even a change that never went through the normal "queue on save" path.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { reconcileCrs } from "../src/domain/crsSync.js";

const { call, owner, pg, db } = await testHotel("2026-10-01");
const [{ id: propertyId }] = (await pg.query(`select id from properties where code = 'WELHAZ'`)).rows;
const waiting = async () => (await pg.query(`select message_type, payload from crs_messages where direction = 'outbound' and status = 'queued' order by created_at`)).rows;

describe("SHR 5-minute check", () => {
  it("does nothing while the SHR connection is off", async () => {
    assert.deepEqual(await reconcileCrs(db, propertyId), { skipped: "SHR connection is off" });
  });

  it("first check queues everything; a second check with no changes queues nothing", async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", { enabled: true, environment: "mock", hotelCode: "WELHAZ", authMode: "wsse_text", timeoutMs: 30000, allowedIps: [] }, owner)).status, 200);
    assert.equal((await call("POST", "/api/integrations/shr/mappings/suggest", {}, owner)).status, 200);
    const first = await reconcileCrs(db, propertyId);
    assert.ok("queued" in first && first.queued > 0, JSON.stringify(first));
    await pg.query(`delete from crs_messages`);
    assert.deepEqual(await reconcileCrs(db, propertyId), { queued: 0 });
  });

  it("a change made behind OnePMS's back (price, min stay, rooms) is caught and queued for those nights only", async () => {
    const [t] = (await pg.query(`select id, code from room_types where code = 'QBSK'`)).rows;
    const [bar] = (await pg.query(`select id from rate_plans where code = 'BAR'`)).rows;
    await pg.query(`insert into daily_rates (property_id, rate_plan_id, room_type_id, stay_date, amount_cents) values ($1, $2, $3, '2026-10-10', 12345)`, [propertyId, bar.id, t.id]);
    await pg.query(`insert into rate_restrictions (property_id, room_type_id, stay_date, min_stay) values ($1, $2, '2026-10-12', 3)`, [propertyId, t.id]);
    await pg.query(`update rooms set is_active = false where id = (select id from rooms where room_type_id = $1 and removed_at is null order by number limit 1)`, [t.id]);
    const r = await reconcileCrs(db, propertyId);
    assert.ok("queued" in r && r.queued >= 3, JSON.stringify(r));
    const q = await waiting();
    const rate = q.find((m: any) => m.message_type === "ari_rate" && m.payload.ratePlanId === bar.id && m.payload.roomTypeId === t.id);
    assert.deepEqual([rate?.payload.from, rate?.payload.to], ["2026-10-10", "2026-10-10"]);
    const restr = q.find((m: any) => m.message_type === "ari_restriction" && m.payload.roomTypeIds?.[0] === t.id);
    assert.deepEqual([restr?.payload.from, restr?.payload.to], ["2026-10-12", "2026-10-12"]);
    assert.ok(q.some((m: any) => m.message_type === "ari_avail" && m.payload.roomTypeId === t.id), "room count change queued");
    await pg.query(`delete from crs_messages`);
    assert.deepEqual(await reconcileCrs(db, propertyId), { queued: 0 }, "nothing new the next time");
  });
});
