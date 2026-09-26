import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);
let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
const body = (extra: object) => ({
  guest: { firstName: "Gov", lastName: "Worker" }, arrivalDate: BD, departureDate: "2026-10-05", roomTypeId: types.QBSK, roomId: rooms["111"],
  adults: 1, children: 0, channel: "walk_in", checkInNow: true, ...extra,
});

describe("manual tax exempt", () => {
  let id = "";
  before(async () => {
    types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    rooms = Object.fromEntries((await call("GET", "/api/rooms", undefined, owner)).body.map((r: any) => [r.number, r.id]));
  });

  it("needs a reason", async () => {
    const r = await call("POST", "/api/reservations", body({ taxExempt: true }), owner);
    assert.equal(r.status, 400);
  });

  it("front desk can't set it", async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const fd = roles.find((x: any) => x.name === "Front Desk");
    await call("POST", "/api/users", { email: "fd2@example.com", displayName: "FD", roleId: fd.id, password: "front desk pass 9" }, owner);
    const c = (await call("POST", "/api/auth/login", { email: "fd2@example.com", password: "front desk pass 9" })).cookie!;
    const r = await call("POST", "/api/reservations", body({ taxExempt: true, taxExemptReason: "US government" }), c);
    assert.equal(r.status, 403);
  });

  it("quote, stay total and calculator show no tax", async () => {
    const q = (await call("GET", `/api/availability?arrival=${BD}&departure=2026-10-05&taxExempt=1`, undefined, owner)).body;
    assert.equal(q.types.find((t: any) => t.code === "QBSK").quote.taxCents, 0);
    const r = await call("POST", "/api/reservations", body({ taxExempt: true, taxExemptReason: "US government", taxExemptId: "GSA-123" }), owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    id = r.body.id;
    const d = (await call("GET", `/api/reservations/${id}`, undefined, owner)).body;
    assert.equal(d.totals.taxCents, 0);
    assert.equal(d.reservation.taxExemptId, "GSA-123");
    const c = (await call("GET", `/api/reservations/${id}/pay-calc?nights=3`, undefined, owner)).body;
    assert.ok(c.nights.every((n: any) => n.taxCents === 0 && n.exemptReason === "manual"));
  });

  it("close day posts room only, records why no tax", async () => {
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    const f = (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body;
    assert.equal(f.balanceCents, 7500);
    const t = (await pg.query(`select count(*)::int n, min(exempt_reason) r from tax_transactions where is_exempt`)).rows[0];
    assert.equal(t.n, 4);
    assert.equal(t.r, "manual: US government");
    const s = (await call("GET", "/api/reservation-search?taxExempt=yes", undefined, owner)).body.rows;
    assert.deepEqual(s.map((x: any) => x.lastName), ["Worker"]);
  });

  it("turning it off charges tax from the next night on, and is logged", async () => {
    const r = await call("PATCH", `/api/reservations/${id}`, { taxExempt: false }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call("POST", "/api/night-audit/close-day", {}, owner)).status, 200);
    const f = (await call("GET", `/api/reservations/${id}/folio`, undefined, owner)).body;
    assert.equal(f.balanceCents, 7500 + 9168);
    const log = (await pg.query(`select count(*)::int n from audit_log where action = 'reservation.tax_exempt_changed'`)).rows[0];
    assert.equal(log.n, 1);
  });
});
