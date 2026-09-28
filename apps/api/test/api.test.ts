import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { connectPglite, seed, type Db } from "@onepms/db";
import { buildApp } from "../src/app.js";
import { canonicalJson } from "../src/audit.js";
import { sha256 } from "../src/auth.js";

process.env.LOG_LEVEL ??= "warn";
const SETUP = "ABCD1234";
const OWNER_PW = "correct horse battery";
const db = (await connectPglite()) as unknown as Db;
await seed(db);
const app = await buildApp({ db, setupCode: SETUP, emailLoginCode: false });

type Res = { status: number; body: any; cookie?: string };
async function call(method: string, url: string, body?: unknown, cookie?: string): Promise<Res> {
  const r = await app.inject({
    method: method as any, url,
    ...(body !== undefined ? { payload: body as any, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) } } : { headers: cookie ? { cookie } : {} }),
  });
  const set = r.cookies.find((c) => c.name === "onepms_session");
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, ...(set ? { cookie: `onepms_session=${set.value}` } : {}) };
}

let owner: string;
let desk: string;

describe("first-time setup", () => {
  it("needs setup and rejects a wrong code", async () => {
    assert.equal((await call("GET", "/api/setup/status")).body.needsSetup, true);
    const r = await call("POST", "/api/setup", { code: "WRONG", email: "owner@example.com", displayName: "Owner", password: OWNER_PW });
    assert.equal(r.status, 403);
  });

  it("rejects a short password", async () => {
    const r = await call("POST", "/api/setup", { code: SETUP, email: "owner@example.com", displayName: "Owner", password: "short" });
    assert.equal(r.status, 400);
  });

  it("creates the owner once, then refuses", async () => {
    const r = await call("POST", "/api/setup", { code: SETUP.toLowerCase(), email: "Owner@Example.com", displayName: "Owner", password: OWNER_PW });
    assert.equal(r.status, 200);
    owner = r.cookie!;
    const again = await call("POST", "/api/setup", { code: SETUP, email: "x@example.com", displayName: "X", password: OWNER_PW });
    assert.equal(again.status, 409);
  });

  it("owner has every permission", async () => {
    const me = await call("GET", "/api/me", undefined, owner);
    assert.equal(me.body.role, "Owner");
    assert.ok(me.body.permissions.includes("settings.tax"));
    assert.equal(me.body.property.code, "WELHAZ");
    assert.match(me.body.businessDate, /^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("sign-in", () => {
  it("blocks unauthenticated access", async () => {
    assert.equal((await call("GET", "/api/me")).status, 401);
    assert.equal((await call("GET", "/api/room-rack")).status, 401);
  });

  it("rejects non-JSON writes (cross-site form protection)", async () => {
    const r = await app.inject({ method: "POST", url: "/api/auth/login", payload: "email=a&password=b", headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.ok(r.statusCode === 415 || r.statusCode === 400);
  });

  it("locks out after 5 wrong passwords", async () => {
    for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/api/auth/login", { email: "owner@example.com", password: "nope" })).status, 401);
    assert.equal((await call("POST", "/api/auth/login", { email: "owner@example.com", password: OWNER_PW })).status, 429);
  });
});

describe("staff and permissions", () => {
  it("owner creates a front desk user who can't edit taxes", async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const fd = roles.find((r: any) => r.name === "Front Desk");
    assert.equal((await call("POST", "/api/users", { email: "desk@example.com", displayName: "Desk", roleId: fd.id, password: "front desk pass 1" }, owner)).status, 200);
    desk = (await call("POST", "/api/auth/login", { email: "desk@example.com", password: "front desk pass 1" })).cookie!;
    assert.ok(desk);
    const r = await call("POST", "/api/tax-rules/24000/versions", { name: "x", ratePercent: 1, effectiveFrom: "2027-01-01", exemptAfterNights: 30, exemptionRetroactive: false }, desk);
    assert.equal(r.status, 403);
    assert.equal((await call("PATCH", "/api/property", { overbookingEnabled: true }, desk)).status, 403);
    assert.equal((await call("GET", "/api/room-rack", undefined, desk)).status, 200);
  });

  it("Owner role permissions can't be edited", async () => {
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    const o = roles.find((r: any) => r.name === "Owner");
    assert.equal((await call("PUT", `/api/roles/${o.id}/permissions`, { codes: [] }, owner)).status, 400);
  });

  it("owner can't deactivate themselves", async () => {
    const me = (await call("GET", "/api/me", undefined, owner)).body;
    assert.equal((await call("PATCH", `/api/users/${me.user.id}`, { isActive: false }, owner)).status, 400);
  });

  it("deactivating a user signs them out", async () => {
    const users = (await call("GET", "/api/users", undefined, owner)).body;
    const d = users.find((u: any) => u.email === "desk@example.com");
    assert.equal((await call("PATCH", `/api/users/${d.id}`, { isActive: false }, owner)).status, 200);
    assert.equal((await call("GET", "/api/me", undefined, desk)).status, 401);
  });
});

describe("hotel settings", () => {
  it("overbooking switch on/off; off resets limit to 0", async () => {
    let p = await call("PATCH", "/api/property", { overbookingEnabled: true, defaultOverbookLimit: 2 }, owner);
    assert.equal(p.body.overbookingEnabled, true);
    assert.equal(p.body.defaultOverbookLimit, 2);
    p = await call("PATCH", "/api/property", { overbookingEnabled: false }, owner);
    assert.equal(p.body.defaultOverbookLimit, 0);
  });

  it("rejects bad values", async () => {
    assert.equal((await call("PATCH", "/api/property", { checkInTime: "3pm" }, owner)).status, 400);
    assert.equal((await call("PATCH", "/api/property", { timezone: "Mars/Base" }, owner)).status, 400);
    assert.equal((await call("PATCH", "/api/property", { id: "hack" }, owner)).status, 400);
  });
});

describe("taxes", () => {
  it("new version ends the old one the day before; history kept", async () => {
    const r = await call("POST", "/api/tax-rules/24500/versions", { name: "City Accommodations Tax", ratePercent: 5.5, effectiveFrom: "2027-01-01", exemptAfterNights: 30, exemptionRetroactive: false }, owner);
    assert.equal(r.status, 200);
    const rows = (await call("GET", "/api/tax-rules", undefined, owner)).body.filter((t: any) => t.code === "24500");
    assert.equal(rows.length, 2);
    const old = rows.find((t: any) => t.effectiveFrom === "2021-06-01");
    assert.equal(old.effectiveTo, "2026-12-31");
    assert.equal(Number(old.ratePercent), 5);
  });

  it("refuses a second version on the same date", async () => {
    const r = await call("POST", "/api/tax-rules/24500/versions", { name: "x", ratePercent: 6, effectiveFrom: "2027-01-01", exemptAfterNights: 30, exemptionRetroactive: false }, owner);
    assert.equal(r.status, 400);
  });
});

describe("rooms", () => {
  it("room rack lists 72 rooms", async () => {
    const r = await call("GET", "/api/room-rack", undefined, owner);
    assert.equal(r.body.rooms.length, 72);
    assert.equal(r.body.rooms[0].number, "101");
  });

  it("out of order needs a reason and is logged in history", async () => {
    const rooms = (await call("GET", "/api/rooms", undefined, owner)).body;
    const r307 = rooms.find((r: any) => r.number === "307");
    assert.equal((await call("PATCH", `/api/rooms/${r307.id}/status`, { serviceStatus: "out_of_order" }, owner)).status, 400);
    assert.equal((await call("PATCH", `/api/rooms/${r307.id}/status`, { serviceStatus: "out_of_order", reason: "AC broken", until: "2099-01-02" }, owner)).status, 200);
    const h = (await call("GET", `/api/rooms/${r307.id}/history`, undefined, owner)).body;
    assert.equal(h[0].reason, "AC broken");
  });

  it("change room 216's type", async () => {
    const rooms = (await call("GET", "/api/rooms", undefined, owner)).body;
    const types = (await call("GET", "/api/room-types", undefined, owner)).body;
    const r216 = rooms.find((r: any) => r.number === "216");
    const dq = types.find((t: any) => t.code === "DQBSK");
    const r = await call("PATCH", `/api/rooms/${r216.id}`, { roomTypeId: dq.id }, owner);
    assert.equal(r.status, 200);
    const after = (await call("GET", "/api/room-types", undefined, owner)).body;
    assert.equal(after.find((t: any) => t.code === "DQBSK").roomCount, 21);
  });

  it("duplicate room number is refused", async () => {
    const types = (await call("GET", "/api/room-types", undefined, owner)).body;
    const r = await call("POST", "/api/rooms", { number: "101", roomTypeId: types[0].id, floor: 1, notes: null, isActive: true }, owner);
    assert.equal(r.status, 409);
  });
});

describe("change history", () => {
  it("records changes with an unbroken hash chain", async () => {
    const log = (await call("GET", "/api/audit-log?limit=500", undefined, owner)).body;
    const actions = log.map((e: any) => e.action);
    for (const a of ["setup.owner_created", "user.created", "settings.property_updated", "tax.new_version", "room.status_changed", "auth.login_failed"]) {
      assert.ok(actions.includes(a), `missing ${a}`);
    }
    // Recompute every hash from the stored rows.
    const rows = (await (db as any).$client.query(`select * from audit_log order by seq`)).rows;
    let prev: string | null = null;
    for (const r of rows) {
      assert.equal(r.prev_hash, prev);
      const body = canonicalJson([prev, r.property_id, r.actor_user_id, r.actor_system, r.action, r.subject_type, r.subject_id, r.before, r.after]);
      assert.equal(r.hash, sha256(body), `hash mismatch at seq ${r.seq}`);
      prev = r.hash;
    }
  });
});
