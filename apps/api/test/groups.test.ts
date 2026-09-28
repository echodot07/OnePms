/**
 * Groups (room blocks) and company accounts: held rooms leave general sale,
 * bookings into the group use them, holding more than is free is refused,
 * rooming list, cutoff release, company negotiated rate and stays.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { releaseCutoffGroups } from "../src/domain/groups.js";

const BD = "2026-10-01";
const { call, owner, pg, db } = await testHotel(BD);
let type: any, other: any, groupId: string, companyId: string, bar: any;
const avail = async (a: string, d: string, q = "") => (await call("GET", `/api/availability?arrival=${a}&departure=${d}${q}`, undefined, owner)).body.types;
const book = (b: object) => call("POST", "/api/reservations", { guest: { firstName: "Test", lastName: "Guest" }, adults: 1, children: 0, channel: "direct", ...b }, owner);

describe("Groups and company accounts", () => {
  it("company account with a negotiated rate", async () => {
    const types = (await call("GET", "/api/room-types", undefined, owner)).body.filter((t: any) => t.isActive && t.roomCount > 0).sort((a: any, b: any) => a.roomCount - b.roomCount);
    type = types.find((t: any) => t.roomCount >= 4); other = types.find((t: any) => t.id !== type.id);
    const plans = (await pg.query(`select id, code from rate_plans where is_active order by code`)).rows;
    bar = plans.find((p: any) => p.code === "BAR");
    const r = await call("POST", "/api/companies", { name: "Acme Corp", code: "ACME", contactName: "Pat", billingEmail: "ap@acme.test", ratePlanId: bar.id, directBillStatus: "approved" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    companyId = r.body.id;
  });

  it("a group holds rooms: they leave general sale", async () => {
    const before = (await avail("2026-10-10", "2026-10-12")).find((t: any) => t.id === type.id).available;
    const r = await call("POST", "/api/groups", {
      name: "Smith Wedding", code: "SMITH26", companyAccountId: companyId, startDate: "2026-10-10", endDate: "2026-10-12", cutoffDate: "2026-10-05",
      allotment: { [type.id]: { "2026-10-10": 2, "2026-10-11": 2, "2026-10-20": 9 } },
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    groupId = r.body.id;
    assert.deepEqual(r.body.allotment, { [type.id]: { "2026-10-10": 2, "2026-10-11": 2 } }, "nights outside the group dropped");
    const after = (await avail("2026-10-10", "2026-10-12")).find((t: any) => t.id === type.id).available;
    assert.equal(after, before - 2);
    const forGroup = (await avail("2026-10-10", "2026-10-12", `&groupBlockId=${groupId}`)).find((t: any) => t.id === type.id).available;
    assert.equal(forGroup, before, "booking into the group sees its held rooms");
    const cal = (await call("GET", "/api/calendar/availability?from=2026-10-10&days=2", undefined, owner)).body;
    assert.equal(cal.types.find((t: any) => t.id === type.id).days[0].groupHeld, 2);
    assert.equal((await call("POST", "/api/groups", { name: "Dup", code: "SMITH26", startDate: "2026-10-10", endDate: "2026-10-11" }, owner)).status, 409, "code unique");
  });

  it("can't hold more rooms than are free", async () => {
    const r = await call("PATCH", `/api/groups/${groupId}`, { allotment: { [type.id]: { "2026-10-10": type.roomCount + 5, "2026-10-11": 2 } } }, owner);
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /can be held/);
  });

  it("hotel full except held rooms: normal booking refused, group booking uses a held room", async () => {
    const free = (await avail("2026-10-10", "2026-10-11")).find((t: any) => t.id === type.id).available;
    for (let i = 0; i < free; i++) assert.equal((await book({ arrivalDate: "2026-10-10", departureDate: "2026-10-11", roomTypeId: type.id })).status, 200);
    const refused = await book({ arrivalDate: "2026-10-10", departureDate: "2026-10-11", roomTypeId: type.id });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /held for a group/);
    const g1 = await book({ arrivalDate: "2026-10-10", departureDate: "2026-10-12", roomTypeId: type.id, groupBlockId: groupId });
    assert.equal(g1.status, 200, JSON.stringify(g1.body));
    const [res] = (await pg.query(`select company_account_id, corporate_name, rp.code from reservations r join reservation_rooms rr on rr.reservation_id = r.id join rate_plans rp on rp.id = rr.rate_plan_id where r.id = $1`, [g1.body.id])).rows;
    assert.equal(res.company_account_id, companyId, "group's company carried to the booking");
    assert.equal(res.corporate_name, "Acme Corp");
    assert.equal(res.code, "BAR", "company's negotiated rate");
  });

  it("rooming list books the rest; the group's grid shows pickup; a 3rd room fails when full", async () => {
    const r = await call("POST", `/api/groups/${groupId}/rooming-list`, { rows: [
      { firstName: "Ann", lastName: "Lee", roomTypeId: type.id },
      { firstName: "Bo", lastName: "Kim", roomTypeId: type.id },
    ] }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.created, 1);
    assert.equal(r.body.failed, 1, "only 2 held; hotel otherwise full");
    const g = (await call("GET", `/api/groups/${groupId}`, undefined, owner)).body;
    const row = g.grid.find((t: any) => t.id === type.id).nights[0];
    assert.deepEqual([row.held, row.booked, row.left], [2, 2, 0]);
    assert.equal(g.rooming.length, 2);
    const list = (await call("GET", "/api/groups", undefined, owner)).body;
    assert.equal(list[0].roomNightsHeld, 4);
    assert.equal(list[0].roomNightsPickedUp, 4);
  });

  it("cancelling a group booking gives the room back to the group, not to general sale", async () => {
    const [res] = (await pg.query(`select id from reservations where group_block_id = $1 order by created_at limit 1`, [groupId])).rows;
    assert.equal((await call("POST", `/api/reservations/${res.id}/cancel`, { reason: "Guest cancelled" }, owner)).status, 200);
    assert.equal((await avail("2026-10-10", "2026-10-11")).find((t: any) => t.id === type.id).available, 0, "still held");
    const g = (await call("GET", `/api/groups/${groupId}`, undefined, owner)).body;
    assert.equal(g.grid.find((t: any) => t.id === type.id).nights[0].left, 1);
  });

  it("after the cutoff, unbooked held rooms go back on sale", async () => {
    assert.equal(await releaseCutoffGroups(db, new Date("2026-10-05T12:00:00Z")), 0, "not past the cutoff yet");
    assert.equal(await releaseCutoffGroups(db, new Date("2026-10-06T18:00:00Z")), 1);
    assert.equal((await avail("2026-10-10", "2026-10-11")).find((t: any) => t.id === type.id).available, 1);
    assert.equal((await call("POST", `/api/groups/${groupId}/release`, {}, owner)).status, 409, "already released");
  });

  it("company page lists its stays and groups; unknown company refused on a booking", async () => {
    const c = (await call("GET", `/api/companies/${companyId}`, undefined, owner)).body;
    assert.ok(c.stays.length >= 2);
    assert.equal(c.groups[0].code, "SMITH26");
    const list = (await call("GET", "/api/companies", undefined, owner)).body;
    assert.equal(list[0].name, "Acme Corp");
    assert.equal((await book({ arrivalDate: "2026-10-15", departureDate: "2026-10-16", roomTypeId: other.id, companyAccountId: "00000000-0000-4000-8000-000000000000" })).status, 400);
    assert.equal((await book({ arrivalDate: "2026-10-15", departureDate: "2026-10-16", roomTypeId: other.id, groupBlockId: groupId })).status, 400, "dates outside the group");
  });
});
