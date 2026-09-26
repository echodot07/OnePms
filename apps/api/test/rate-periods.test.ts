import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner } = await testHotel(BD);

describe("Rates & Taxes periods", () => {
  let id = "";
  let bar = "";
  before(async () => {
    const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
    const r = await call("POST", "/api/reservations", {
      guest: { firstName: "Rate", lastName: "Grid" }, arrivalDate: BD, departureDate: "2026-10-06", roomTypeId: types.QBSK, roomId: rooms["112"],
      adults: 1, children: 0, channel: "phone",
    }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.id;
  });
  const periods = async () => (await call("GET", `/api/reservations/${id}/rate-periods`, undefined, owner)).body;
  const change = (b: object) => call("POST", `/api/reservations/${id}/rate-periods`, b, owner);
  const show = (p: any) => p.periods.map((x: any) => `${x.startDate.slice(8)}-${x.endDate.slice(8)} ${x.ratePlanCode} ${x.amountCents}${x.complimentary ? " comp" : ""}${x.override ? " ovr" : ""}${x.locked ? " locked" : ""}`);

  it("starts as one period with tax", async () => {
    const p = await periods();
    bar = p.plans.find((x: any) => x.code === "BAR").id;
    assert.deepEqual(show(p), ["01-05 BAR 7500"]);
    assert.equal(p.periods[0].taxCents, 1668);
    assert.equal(p.periods[0].nights, 5);
  });

  it("auto-fill a typed rate for some nights splits the period", async () => {
    const r = await change({ startDate: "2026-10-02", endDate: "2026-10-03", amountCents: 5000 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, 2);
    assert.deepEqual(show(await periods()), ["01-01 BAR 7500", "02-03 BAR 5000 ovr", "04-05 BAR 7500"]);
  });

  it("complimentary night: $0 and no tax; undo brings the price back", async () => {
    assert.equal((await change({ startDate: "2026-10-05", endDate: "2026-10-05", complimentary: true })).status, 200);
    let p = await periods();
    const comp = p.periods.find((x: any) => x.complimentary);
    assert.equal(comp.amountCents, 0);
    assert.equal(comp.taxCents, 0);
    assert.equal((await change({ startDate: "2026-10-05", endDate: "2026-10-05", complimentary: false })).status, 200);
    p = await periods();
    assert.equal(p.periods.at(-1).amountCents, 7500);
  });

  it("picking a rate code again uses its price", async () => {
    assert.equal((await change({ startDate: "2026-10-02", endDate: "2026-10-03", ratePlanId: bar })).status, 200);
    assert.deepEqual(show(await periods()), ["01-05 BAR 7500"]);
  });

  it("nights already charged are locked", async () => {
    assert.equal((await call("POST", `/api/reservations/${id}/check-in`, {}, owner)).status, 200);
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    assert.deepEqual(show(await periods()), ["01-01 BAR 7500 locked", "02-05 BAR 7500"]);
    const r = await change({ startDate: "2026-10-01", endDate: "2026-10-01", amountCents: 1000 });
    assert.equal(r.status, 409);
    const ok = await change({ startDate: "2026-10-01", endDate: "2026-10-05", amountCents: 6000 });
    assert.equal(ok.body.changed, 4);
    assert.equal(ok.body.skipped, 1);
  });
});
