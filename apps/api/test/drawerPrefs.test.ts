/**
 * After night audit, staff who take cash must open a drawer before working
 * (the hotel can switch this to "always" or "off"); each person's side-menu
 * choices are saved on their own account.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { ADMIN_SECTIONS } from "../src/domain/adminSettings.js";

const { call, owner } = await testHotel("2026-10-01");
const required = async () => (await call("GET", "/api/cash-shift/required", undefined, owner)).body;

describe("Open a drawer after night audit", () => {
  it("not asked before ever having a drawer", async () => {
    assert.equal((await required()).required, false);
  });

  it("asked once night audit has closed the day, until the drawer is open", async () => {
    assert.equal((await call("POST", "/api/cash-shift/open", { drawerName: "Front Desk 2", openingFloatCents: 15000 }, owner)).status, 200);
    assert.equal((await required()).required, false, "drawer is open");
    const close = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(close.status, 200, JSON.stringify(close.body));
    const r = await required();
    assert.deepEqual(r, { required: true, businessDate: "2026-10-02", drawerName: "Front Desk 2", openingFloatCents: 15000 });
    assert.equal((await call("POST", "/api/cash-shift/open", { drawerName: "Front Desk 2", openingFloatCents: 15000 }, owner)).status, 200);
    assert.equal((await required()).required, false);
  });

  it("the hotel can make it always, or switch it off", async () => {
    await call("POST", "/api/cash-shift/close", { countedCashCents: 15000 }, owner);
    assert.equal((await required()).required, false, "closed today: after_audit doesn't ask again the same day");
    const put = (rule: string) => call("PUT", "/api/admin-settings/shiftClose", { ...ADMIN_SECTIONS.shiftClose.defaults, requireOpenDrawer: rule }, owner);
    assert.equal((await put("always")).status, 200);
    assert.equal((await required()).required, true);
    await put("off");
    assert.equal((await required()).required, false);
  });
});

describe("My side menu", () => {
  it("saves hidden pages and the folded menu for this person only", async () => {
    const r = await call("PUT", "/api/me/preferences", { navHidden: ["groups", "revenue"], navCollapsed: true }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const me = (await call("GET", "/api/me", undefined, owner)).body;
    assert.deepEqual(me.prefs, { navHidden: ["groups", "revenue"], navCollapsed: true });
    await call("PUT", "/api/me/preferences", { navCollapsed: false }, owner);
    assert.deepEqual((await call("GET", "/api/me", undefined, owner)).body.prefs, { navHidden: ["groups", "revenue"], navCollapsed: false });
    assert.equal((await call("PUT", "/api/me/preferences", { theme: "x" }, owner)).status, 400);
  });
});
