/**
 * Automation Engine: a rule turns an event into a task or an alert, with
 * {{guest}} / {{confirmation}} filled in. Disabled rules do nothing, and the
 * daily scheduled pass runs once per hotel per local day.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { runScheduledAutomations } from "../src/domain/automations.js";
import { appContext } from "../src/app.js";

const BD = "2026-10-01";
const { call, owner, app } = await testHotel(BD);
let types: Record<string, string> = {};

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
});

const book = () => call("POST", "/api/reservations", {
  guest: { firstName: "Ada", lastName: "Lovelace" }, arrivalDate: BD, departureDate: "2026-10-03",
  roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone",
}, owner);

describe("Automation Engine", () => {
  it("lists the trigger and action catalog", async () => {
    const r = await call("GET", "/api/automations", undefined, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.triggers.some((t: any) => t.id === "reservation.created"));
    assert.ok(r.body.actions.some((a: any) => a.id === "create_task"));
  });

  it("a reservation.created rule opens a task with the template filled in", async () => {
    const made = await call("POST", "/api/automations", {
      name: "Welcome new bookings", trigger: "reservation.created", action: "create_task",
      config: { title: "Welcome {{guest}} ({{confirmation}})", category: "front_desk", priority: "high" },
    }, owner);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    await book();
    const tasks = (await call("GET", "/api/tasks?status=open", undefined, owner)).body;
    const t = tasks.find((x: any) => x.title.startsWith("Welcome Ada Lovelace ("));
    assert.ok(t, "task created from the automation: " + JSON.stringify(tasks.map((x: any) => x.title)));
    assert.equal(t.source, "automation");
    assert.equal(t.category, "front_desk");
    assert.equal(t.priority, "high");
  });

  it("a disabled rule does nothing", async () => {
    const a = (await call("POST", "/api/automations", { name: "Off rule", trigger: "reservation.created", action: "notify", config: { title: "should not fire" } }, owner)).body;
    await call("PATCH", `/api/automations/${a.id}`, { enabled: false }, owner);
    await book();
    const notifs = (await call("GET", "/api/notifications", undefined, owner)).body;
    assert.ok(!notifs.rows.some((n: any) => n.title === "should not fire"), "disabled rule stayed silent");
  });

  it("invalid config is rejected", async () => {
    const r = await call("POST", "/api/automations", { name: "No title", trigger: "daily", action: "create_task", config: {} }, owner);
    assert.equal(r.status, 400);
  });

  it("the daily pass runs once per local day", async () => {
    await call("POST", "/api/automations", { name: "Morning sweep", trigger: "daily", action: "notify", config: { title: "Good morning", audiencePermission: "dashboard.view" } }, owner);
    const ctx = appContext(app);
    const first = await runScheduledAutomations(ctx, new Date("2026-10-02T14:00:00Z"));
    assert.ok(first.some((x) => x.ran >= 1), "ran on the first pass of the day");
    const again = await runScheduledAutomations(ctx, new Date("2026-10-02T15:00:00Z"));
    assert.ok(!again.length, "does not run twice the same day");
    const nextDay = await runScheduledAutomations(ctx, new Date("2026-10-03T14:00:00Z"));
    assert.ok(nextDay.some((x) => x.ran >= 1), "runs again the next day");
    assert.ok((await call("GET", "/api/notifications", undefined, owner)).body.rows.some((n: any) => n.title === "Good morning"));
  });

  it("permission is required", async () => {
    assert.equal((await call("GET", "/api/automations")).status, 401);
  });
});
