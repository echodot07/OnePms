/**
 * SHR Generic HTNG: the Mock Test Center runs every scenario through the
 * real inbound endpoint and the real outbound queue, and each test's own
 * assertions must pass (not just HTTP 200).
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg } = await testHotel(BD);

const MOCK = { enabled: true, environment: "mock", hotelCode: "WELHAZ", authMode: "wsse_text", timeoutMs: 30000, allowedIps: [] };

describe("SHR mock test center", () => {
  before(async () => {
    const r = await call("PUT", "/api/integrations/shr", MOCK, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = await call("POST", "/api/integrations/shr/mappings/suggest", {}, owner);
    assert.equal(m.status, 200, JSON.stringify(m.body));
    assert.ok(m.body.added >= 5);
  });

  it("the allowed-IP list (SHR's real addresses) never blocks mock tests", async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", { ...MOCK, allowedIps: ["192.168.0.91"] }, owner)).status, 200);
    const r = await call("POST", "/api/integrations/shr/tests/new_reservation/run", {}, owner);
    assert.equal(r.body.result, "passed", r.body.failureReason);
    assert.equal((await call("PUT", "/api/integrations/shr", MOCK, owner)).status, 200);
  });

  it("RUN ALL MOCK TESTS: every scenario passes its own assertions", async () => {
    const r = await call("POST", "/api/integrations/shr/tests/run-all", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const failed = r.body.runs.filter((x: any) => x.result !== "passed").map((x: any) => `${x.test}: ${x.failureReason}`);
    assert.deepEqual(failed, []);
    assert.equal(r.body.passed, r.body.total);
  });

  it("mock reservations are labelled as tests", async () => {
    const rows = (await pg.query(`select is_test, integration_environment, external_reservation_id from reservations where external_reservation_id like 'MOCK-SHR-%'`)).rows;
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r: any) => r.is_test && r.integration_environment === "mock"));
  });

  it("a fake reservation arriving today shows on the dashboard with a Test badge but isn't counted", async () => {
    const r = await call("POST", "/api/integrations/shr/tests/new_reservation/run", { arrival: "today" }, owner);
    assert.equal(r.body.result, "passed", r.body.failureReason);
    const d = await call("GET", "/api/dashboard", undefined, owner);
    const mine = d.body.arrivals.filter((x: any) => x.id === r.body.reservationId);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].isTest, true);
    assert.equal(d.body.tiles.arrivals.due, d.body.arrivals.filter((x: any) => !x.isTest).length);
  });

  it("opening the inbound address in a browser says it's working", async () => {
    const r = await call("GET", "/api/integrations/shr/htng");
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
  });

  it("Delete Mock Test Data removes mock reservations, closes test errors and (if asked) test history", async () => {
    const open = async () => (await pg.query(`select count(*)::int n from crs_dead_letters d join crs_messages m on m.id = d.crs_message_id where m.is_test and d.resolved_at is null`)).rows[0].n;
    assert.equal(await open(), 0, "errors from passed mock tests are closed straight away");
    const r = await call("POST", "/api/integrations/shr/tests/cleanup", { confirm: "DELETE MOCK DATA", history: true }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.deleted > 0 && r.body.historyDeleted > 0);
    assert.equal(await open(), 0);
    const alerts = (await pg.query(`select count(*)::int n from notifications where title like 'SHR%' and read_at is null`)).rows[0].n;
    assert.equal(alerts, 0, "mock tests never leave unread staff alerts");
    const t = await call("GET", "/api/integrations/shr/tests", undefined, owner);
    assert.equal(t.body.mockData, 0);
    assert.equal(t.body.runs.length, 0);
    const d = await call("GET", "/api/dashboard", undefined, owner);
    assert.equal(d.body.arrivals.filter((x: any) => x.isTest).length, 0);
    const c = await call("GET", "/api/integrations/shr/certification", undefined, owner);
    assert.ok(!c.body.reasons.some((x: string) => x.includes("mapping error")), c.body.reasons.join("; "));
  });

  it("UAT without SHR's endpoint keeps real updates queued (never failed or dropped)", async () => {
    const r = await call("PUT", "/api/integrations/shr", { ...MOCK, environment: "uat" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    await pg.query(`insert into crs_messages (property_id, direction, message_type, status, payload, external_message_id)
      select property_id, 'outbound', 'ari_rate', 'queued', '{}'::jsonb, 'HOLD-TEST-1' from integration_connections limit 1`);
    const p = await call("POST", "/api/integrations/shr/queue/process", {}, owner);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const row = (await pg.query(`select status, attempt_count from crs_messages where external_message_id = 'HOLD-TEST-1'`)).rows[0];
    assert.equal(row.status, "queued");
    assert.equal(row.attempt_count, 0);
    const h = await call("GET", "/api/integrations/shr/health", undefined, owner);
    assert.equal(h.body.endpointHealth, "not set up");
    assert.ok(h.body.warnings.some((w: any) => w.key === "setup"));
    const st = await call("GET", "/api/integrations/shr/errors", undefined, owner);
    assert.ok(st.body.rows.every((e: any) => !e.isTest));
  });

  it("OnePMS's own inbound address can't be saved as SHR's endpoint", async () => {
    const r = await call("PUT", "/api/integrations/shr", { ...MOCK, environment: "uat", endpoint: "https://192.168.0.91:3001/api/integrations/shr/htng" }, owner);
    assert.equal(r.status, 400);
    assert.match(JSON.stringify(r.body), /OnePMS's own address/);
  });

  it("Reset SHR setup: typed confirmation, Owner only, and everything starts fresh", async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", MOCK, owner)).status, 200);
    await call("POST", "/api/integrations/shr/mappings/suggest", {}, owner);
    await call("POST", "/api/integrations/shr/tests/run-all", {}, owner);
    const realRes = (await pg.query(`select count(*)::int n from reservations where not is_test`)).rows[0].n;
    assert.equal((await call("POST", "/api/integrations/shr/reset", { confirm: "reset" }, owner)).status, 400);
    const r = await call("POST", "/api/integrations/shr/reset", { confirm: "RESET SHR" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.mappingsDeleted > 0 && r.body.testResultsDeleted > 0);
    const c = (await call("GET", "/api/integrations/shr", undefined, owner)).body.connection;
    assert.equal(c.environment, "disabled");
    assert.equal(c.enabled, false);
    assert.equal(c.passwordSaved, false);
    assert.equal(c.inboundPasswordSaved, false);
    assert.equal((await call("GET", "/api/integrations/shr/mappings", undefined, owner)).body.mappings.length, 0);
    assert.equal((await call("GET", "/api/integrations/shr/errors?show=all&tests=1", undefined, owner)).body.rows.length, 0);
    assert.equal((await call("GET", "/api/integrations/shr/messages", undefined, owner)).body.rows.length, 0);
    assert.equal((await call("GET", "/api/integrations/shr/tests", undefined, owner)).body.runs.length, 0);
    const cert = (await call("GET", "/api/integrations/shr/certification", undefined, owner)).body;
    assert.equal(cert.mock.passed, 0);
    assert.equal((await pg.query(`select count(*)::int n from reservations where not is_test`)).rows[0].n, realRes, "real reservations untouched");
    assert.equal((await pg.query(`select count(*)::int n from audit_log where action = 'integration.shr_reset'`)).rows[0].n, 1);
  });
});
