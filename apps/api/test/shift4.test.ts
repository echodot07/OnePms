/**
 * Shift4 integration (not certified): exchange, encryption, secrets never
 * returned or logged, payments (auth, capture, sale, refund, void,
 * incremental, lookup), duplicates, timeout reconciliation, token revocation,
 * property isolation, permissions, host allowlist and the production gate.
 * MOCK uses the in-process fake Shift4; "real" hosts are a fake transport
 * that records every URL (nothing leaves this computer).
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { OWNER_PW, testHotel } from "./helpers.js";
import { assertAllowedUrl, sanitize, Shift4Blocked } from "../src/integrations/shift4/config.js";
import { mockLookupDown, mockNext } from "../src/integrations/shift4/mock.js";
import type { Transport } from "../src/integrations/shift4/client.js";

const BD = "2026-10-01";
const REAL_GUID = "11111111-2222-3333-4444-555555555555";
process.env.SHIFT4_CLIENT_GUID = REAL_GUID;

/** Stands in for api.shift4test.com: records URLs, answers the token exchange and invoice lookups. */
const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
const fakeReal: Transport = async (r) => {
  seen.push({ url: r.url, headers: r.headers, ...(r.body ? { body: r.body } : {}) });
  if (r.url.endsWith("/credentials/accesstoken")) {
    const b = JSON.parse(r.body!);
    if (b.credential.clientGuid !== REAL_GUID || b.credential.authToken !== "CERT-AUTH-TOKEN-0001") return { status: 400, body: JSON.stringify({ result: [{ error: { primaryCode: 9864, shortText: "INVALID AUTH TOKEN" } }] }) };
    return { status: 200, body: JSON.stringify({ result: [{ credential: { accessToken: "CERT-ACCESS-TOKEN-ABCDEF123456" } }] }) };
  }
  if (r.headers.AccessToken !== "CERT-ACCESS-TOKEN-ABCDEF123456") return { status: 401, body: JSON.stringify({ result: [{ error: { primaryCode: 9864, shortText: "INVALID ACCESS TOKEN" } }] }) };
  return { status: 400, body: JSON.stringify({ result: [{ error: { primaryCode: 9815, shortText: "INVOICE NOT FOUND" } }] }) };
};

const { call, owner, pg } = await testHotel(BD, { shift4Transport: fakeReal });
let n = 0;
const key = () => `s4-${++n}-${Date.now()}`;
let folioId: string;
let resId: string;
let manager: string;
let desk: string;

before(async () => {
  const types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  const r = await call("POST", "/api/reservations", { guest: { firstName: "Card", lastName: "Holder" }, arrivalDate: BD, departureDate: "2026-10-03", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "walk_in" }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  resId = r.body.id;
  folioId = (await call("GET", `/api/reservations/${resId}/folio`, undefined, owner)).body.folio.id;
  const roles = (await call("GET", "/api/roles", undefined, owner)).body;
  for (const [role, email] of [["Manager", "mgr@example.com"], ["Front Desk", "fd@example.com"]] as const) {
    await call("POST", "/api/users", { email, displayName: role, roleId: roles.find((x: any) => x.name === role).id, password: "long enough pass 1" }, owner);
  }
  manager = (await call("POST", "/api/auth/login", { email: "mgr@example.com", password: "long enough pass 1" })).cookie!;
  desk = (await call("POST", "/api/auth/login", { email: "fd@example.com", password: "long enough pass 1" })).cookie!;
});

const dbText = async () => {
  const tables = ["shift4_merchant_tokens", "shift4_transactions", "shift4_activity_logs", "shift4_errors", "shift4_certification_runs", "audit_log", "payment_transactions", "folio_entries"];
  let all = "";
  for (const t of tables) all += JSON.stringify((await pg.query(`select * from ${t}`)).rows);
  return all;
};

describe("Shift4: safety rules (unit)", () => {
  it("host allowlist: MOCK only the fake, certification only api.shift4test.com, production only api.shift4api.net", () => {
    assert.throws(() => assertAllowedUrl("mock", "https://api.shift4api.net/api/rest/v1/transactions/sale"), Shift4Blocked);
    assert.throws(() => assertAllowedUrl("certification", "https://api.shift4api.net/api/rest/v1/x"), Shift4Blocked);
    assert.throws(() => assertAllowedUrl("certification", "https://evil.example.com/api/rest/v1/x"), Shift4Blocked);
    assert.throws(() => assertAllowedUrl("certification", "http://api.shift4test.com/api/rest/v1/x"), Shift4Blocked);
    assert.throws(() => assertAllowedUrl("production", "https://api.shift4test.com/api/rest/v1/x"), Shift4Blocked);
    assertAllowedUrl("certification", "https://api.shift4test.com/api/rest/v1/x");
    assertAllowedUrl("mock", "mock://shift4/api/rest/v1/x");
  });

  it("sanitize: tokens masked, card number to last 4, CVV/track/PIN removed", () => {
    const out = JSON.stringify(sanitize({ headers: { AccessToken: "SECRETTOKEN9876" }, credential: { authToken: "AUTHTOKEN1234", clientGuid: REAL_GUID },
      card: { number: "4111111111111111", cvv: "123", securityCode: "999", trackData: "%B4111", token: { value: "GTV-TOKEN-ABCD" } }, note: "guest said 4111111111111111" }));
    for (const secret of ["SECRETTOKEN9876", "AUTHTOKEN1234", REAL_GUID, "4111111111111111", "123\"", "%B4111", "GTV-TOKEN-ABCD"]) assert.ok(!out.includes(secret), secret);
    assert.match(out, /••••1111/);
  });
});

describe("Shift4: MOCK payments through the folio", () => {
  it("starts in MOCK; the Client GUID and tokens are never returned to the browser", async () => {
    const g = await call("GET", "/api/shift4", undefined, owner);
    assert.equal(g.body.connection.environment, "mock");
    assert.equal(g.body.clientGuidConfigured, true);
    assert.ok(!JSON.stringify(g.body).includes(REAL_GUID));
  });

  it("authorize at check-in ($337), increase for an extension (+$79), capture at checkout", async () => {
    const a = await call("POST", `/api/folios/${folioId}/authorize`, { amountCents: 33700, idempotencyKey: key(), cardBrand: "VISA", cardLast4: "1111" }, owner);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const authId = a.body.paymentId;
    const inc = await call("POST", `/api/payments/${authId}/increment`, { amountCents: 7900, idempotencyKey: key() }, owner);
    assert.equal(inc.status, 200, JSON.stringify(inc.body));
    const f = (await call("GET", `/api/reservations/${resId}/folio`, undefined, owner)).body;
    const open = f.authorizations.find((x: any) => x.id === authId);
    assert.equal(open.amountCents, 41600, "one authorization, raised on the same invoice");
    const cap = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", useAuthorizationId: authId, amountCents: 30000, idempotencyKey: key() }, owner);
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    const rows = (await pg.query(`select operation, status, invoice from shift4_transactions where not is_test order by created_at`)).rows;
    assert.deepEqual(rows.map((r: any) => `${r.operation}:${r.status}`), ["authorization:approved", "incremental:approved", "capture:approved"]);
    assert.equal(new Set(rows.map((r: any) => r.invoice)).size, 1, "same invoice for all three");
    assert.ok(!rows.some((r: any) => r.operation === "void" || r.operation === "refund"), "unused authorization isn't reversed automatically");
    const links = (await pg.query(`select distinct reservation_id, folio_id from shift4_transaction_links`)).rows;
    assert.deepEqual(links, [{ reservation_id: resId, folio_id: folioId }]);
  });

  it("sale, refund to the same card, void of a same-day sale", async () => {
    const sale = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "1111", amountCents: 5000, idempotencyKey: key() }, owner);
    assert.equal(sale.body.status, "approved", JSON.stringify(sale.body));
    const ref = await call("POST", `/api/payments/${sale.body.paymentId}/refund`, { amountCents: 2000, reason: "Overcharged", idempotencyKey: key() }, owner);
    assert.equal(ref.body.status, "approved", JSON.stringify(ref.body));
    const sale2 = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "1111", amountCents: 1500, idempotencyKey: key() }, owner);
    const v = await call("POST", `/api/payments/${sale2.body.paymentId}/void`, { reason: "Wrong amount", idempotencyKey: key() }, owner);
    assert.equal(v.body.status, "approved", JSON.stringify(v.body));
    const ops = (await pg.query(`select operation, status, parent_invoice from shift4_transactions where operation in ('refund','void') and not is_test`)).rows;
    assert.equal(ops.length, 2);
    assert.ok(ops.every((o: any) => o.status === "approved" && o.parent_invoice));
  });

  it("a declined card is recorded as declined (never approved) with an error", async () => {
    const r = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "0002", amountCents: 1000, idempotencyKey: key() }, owner);
    assert.equal(r.status, 402, "declined");
    const [e] = (await pg.query(`select kind from shift4_errors where kind = 'declined' and not is_test`)).rows;
    assert.ok(e);
  });

  it("duplicate: the same request twice reaches Shift4 once", async () => {
    const k = key();
    const body = { method: "card", cardBrand: "VISA", cardLast4: "1111", amountCents: 1234, idempotencyKey: k };
    const a = await call("POST", `/api/folios/${folioId}/payments`, body, owner);
    const b = await call("POST", `/api/folios/${folioId}/payments`, body, owner);
    assert.equal(a.body.paymentId, b.body.paymentId);
    assert.equal((await pg.query(`select count(*)::int n from shift4_transactions where request_key = $1`, [`sale:${k}`])).rows[0].n, 1);
  });

  it("timeout with a lost answer: UNKNOWN, no more card payments on the folio, Check with Shift4 finishes it and posts the folio", async () => {
    mockNext("lost_response");
    mockLookupDown(1);
    const r = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "1111", amountCents: 4200, idempotencyKey: key() }, owner);
    assert.equal(r.status, 504, "unknown result");
    const [t] = (await pg.query(`select id, status, needs_reconciliation, payment_transaction_id from shift4_transactions where status = 'unknown' and not is_test`)).rows;
    assert.ok(t?.needs_reconciliation);
    const posted = async () => (await pg.query(`select count(*)::int n from folio_entries where payment_transaction_id = $1`, [t.payment_transaction_id])).rows[0].n;
    assert.equal(await posted(), 0, "nothing posted while unknown");
    const blocked = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "1111", amountCents: 4200, idempotencyKey: key() }, owner);
    assert.equal(blocked.status, 409, "no new card payment until it's checked");
    assert.equal((await call("POST", `/api/shift4/transactions/${t.id}/reconcile`, {}, desk)).status, 403, "front desk can't reconcile");
    const rec = await call("POST", `/api/shift4/transactions/${t.id}/reconcile`, {}, manager);
    assert.equal(rec.status, 200, JSON.stringify(rec.body));
    assert.equal(rec.body.result, "approved");
    assert.equal(rec.body.payment.posted, true);
    assert.equal((await pg.query(`select status from payment_transactions where id = $1`, [t.payment_transaction_id])).rows[0].status, "approved");
    assert.equal(await posted(), 1, "the planned folio payment is posted once confirmed");
  });

  it("a timeout that was never processed: checked with Shift4 → declined, nothing posted", async () => {
    const r = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "0119", amountCents: 999, idempotencyKey: key() }, owner);
    assert.equal(r.status, 504);
    const [t] = (await pg.query(`select id, payment_transaction_id from shift4_transactions where status = 'unknown' and reconciled_at is null and not is_test`)).rows;
    const rec = await call("POST", `/api/shift4/transactions/${t.id}/reconcile`, {}, owner);
    assert.equal(rec.body.result, "declined");
    assert.equal((await pg.query(`select status from payment_transactions where id = $1`, [t.payment_transaction_id])).rows[0].status, "declined");
  });

  it("MOCK Test Center: every mock-runnable test passes its own database checks", async () => {
    const r = await call("POST", "/api/shift4/tests/run-all", { mode: "mock" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const failed = r.body.runs.filter((x: any) => x.result === "failed").map((x: any) => `${x.testKey}: ${JSON.stringify(x.details)}`);
    assert.deepEqual(failed, []);
    assert.ok(r.body.passed >= 25);
    // Token revocation was exercised and MOCK reconnected itself afterwards.
    assert.ok((await pg.query(`select count(*)::int n from shift4_errors where kind = 'token_revoked'`)).rows[0].n >= 1);
    // Hotel workflow tests run on a TEST reservation (SHIFT4 TEST GUEST) and link the Shift4 transaction to it and its folio.
    const checkin = r.body.runs.find((x: any) => x.testKey === "hotel_checkin");
    assert.equal(checkin.result, "passed");
    assert.ok(checkin.reservationId && checkin.folioId);
    const [res] = (await pg.query(`select r.is_test, g.last_name from reservations r join guests g on g.id = r.primary_guest_id where r.id = $1`, [checkin.reservationId])).rows;
    assert.deepEqual([res.is_test, res.last_name], [true, "SHIFT4 TEST GUEST"]);
    const [amt] = (await pg.query(`select t.amount_cents from shift4_transactions t join shift4_transaction_links l on l.transaction_id = t.id where l.reservation_id = $1`, [checkin.reservationId])).rows;
    assert.equal(Number(amt.amount_cents), 33700, "$237 room + $100 security");
    // Device tests without a documented Commerce Engine request stay BLOCKED.
    assert.equal(r.body.runs.find((x: any) => x.testKey === "dev_receipt").result, "blocked");
  });

  it("no card number, CVV, Auth Token or Access Token anywhere in the database or logs", async () => {
    const text = await dbText();
    assert.ok(!/\b4111111111111111\b/.test(text));
    const tokens = (await pg.query(`select access_token_enc from shift4_merchant_tokens`)).rows;
    assert.ok(tokens.length >= 1 && tokens.every((t: any) => !t.access_token_enc.startsWith("mock-at-")), "encrypted at rest");
    assert.ok(!/mock-at-[0-9a-f]{24}/.test(text), "Access Tokens only appear encrypted");
  });
});

describe("Shift4: certification connection", () => {
  it("front desk can't see Shift4; a manager can look but not configure", async () => {
    assert.equal((await call("GET", "/api/shift4", undefined, desk)).status, 403);
    assert.equal((await call("GET", "/api/shift4", undefined, manager)).status, 200);
    assert.equal((await call("PUT", "/api/shift4/connection", { environment: "certification", method: "commerce_engine_cloud", timeoutSeconds: 60 }, manager)).status, 403);
    assert.equal((await call("GET", "/api/shift4/activity", undefined, manager)).status, 200);
  });

  it("switch to CERTIFICATION; exchange the Auth Token (never stored), Access Token encrypted and never returned", async () => {
    assert.equal((await call("PUT", "/api/shift4/connection", { environment: "production", method: "commerce_engine_cloud", timeoutSeconds: 60 }, owner)).status, 400, "production only by activation");
    assert.equal((await call("PUT", "/api/shift4/connection", { environment: "certification", method: "utg", timeoutSeconds: 60 }, owner)).status, 400, "UTG needs a hotel-network address: not allowed");
    const early = await call("PUT", "/api/shift4/connection", { environment: "certification", method: "commerce_engine_cloud", timeoutSeconds: 60 }, owner);
    assert.equal(early.status, 409, "certification gate: no certification Access Token yet");
    assert.match(early.body.error, /Request Client GUID and certification Auth Token from your Shift4 API Analyst/);
    const bad = await call("POST", "/api/shift4/access-token", { environment: "certification", authToken: "WRONG-AUTH-TOKEN-99" }, owner);
    assert.equal(bad.status, 502);
    const ok = await call("POST", "/api/shift4/access-token", { environment: "certification", authToken: "CERT-AUTH-TOKEN-0001" }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await call("PUT", "/api/shift4/connection", { environment: "certification", method: "commerce_engine_cloud", timeoutSeconds: 60 }, owner)).status, 200);
    const ex = seen.find((x) => x.url.endsWith("/credentials/accesstoken"))!;
    assert.equal(ex.url, "https://api.shift4test.com/api/rest/v1/credentials/accesstoken");
    assert.deepEqual([ex.headers.InterfaceName, ex.headers.CompanyName], ["OnePMS", "OnePMS"]);
    assert.match(ex.headers.InterfaceVersion!, /^\d+\.\d+\.\d+$/);
    const g = await call("GET", "/api/shift4", undefined, owner);
    assert.equal(g.body.tokens.certification.configured, true);
    assert.ok(!JSON.stringify(g.body).includes("CERT-ACCESS-TOKEN-ABCDEF123456"));
    const text = await dbText();
    assert.ok(!text.includes("CERT-AUTH-TOKEN-0001"), "Auth Token discarded");
    assert.ok(!text.includes("CERT-ACCESS-TOKEN-ABCDEF123456"), "Access Token only encrypted");
    const run = (await pg.query(`select result from shift4_certification_runs where test_key = 'auth_exchange' and mode = 'certification' order by created_at desc limit 1`)).rows[0];
    assert.equal(run.result, "passed");
  });

  it("certification calls carry the four headers and never reach production", async () => {
    const t = await call("POST", "/api/shift4/test-connection", {}, owner);
    assert.equal(t.body.ok, true, JSON.stringify(t.body));
    const last = seen.at(-1)!;
    assert.equal(last.headers.AccessToken, "CERT-ACCESS-TOKEN-ABCDEF123456");
    for (const h of ["InterfaceVersion", "InterfaceName", "CompanyName"]) assert.ok(last.headers[h], h);
    const cert = await call("POST", "/api/shift4/tests/run-all", { mode: "certification" }, owner);
    assert.equal(cert.status, 200);
    const by = Object.fromEntries(cert.body.runs.map((r: any) => [r.testKey, r.result]));
    assert.equal(by.auth_call, "passed");
    assert.equal(by.auth_invalid_token, "passed");
    assert.equal(by.pay_sale, "blocked", "needs the certification terminal");
    assert.ok(seen.every((x) => x.url.startsWith("https://api.shift4test.com/")), "never a production host");
    const act = await call("GET", "/api/shift4/activity", undefined, owner);
    assert.ok(!JSON.stringify(act.body).includes("CERT-ACCESS-TOKEN-ABCDEF123456"));
  });

  it("a real payment in CERTIFICATION without a terminal for the station is refused (no guessing)", async () => {
    const r = await call("POST", `/api/folios/${folioId}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "1111", amountCents: 1000, idempotencyKey: key() }, owner);
    assert.notEqual(r.body?.status, "approved");
    assert.ok((await pg.query(`select count(*)::int n from shift4_errors where kind = 'device_unavailable' and not is_test`)).rows[0].n >= 1);
  });

  it("production gate: typed confirmation, APPROVED record with date/analyst/approver, production token, checklist and script", async () => {
    assert.equal((await call("POST", "/api/shift4/activate-production", { confirm: "yes" }, owner)).status, 400);
    const r = await call("POST", "/api/shift4/activate-production", { confirm: "ACTIVATE SHIFT4 PRODUCTION" }, owner);
    assert.equal(r.status, 409);
    const reasons = r.body.reasons.join(" | ");
    for (const want of [/APPROVED/, /approval date/, /Analyst/, /production merchant Access Token/, /Checklist/, /test script/]) assert.match(reasons, want);
    const noFields = await call("PUT", "/api/shift4/certification", { status: "approved", analystName: null, caseRef: null, scriptReceived: true, startDate: null, approvalDate: null, approvedBy: null, notes: null, checklist: {} }, owner);
    assert.equal(noFields.status, 400, "APPROVED needs Shift4's details");
    const self = await call("PUT", "/api/shift4/certification", { status: "production_enabled", analystName: "x", caseRef: null, scriptReceived: true, startDate: null, approvalDate: "2026-10-01", approvedBy: "x", notes: null, checklist: {} }, owner);
    assert.equal(self.status, 400, "production can't be set by editing the record");
    assert.equal((await pg.query(`select environment from shift4_connections`)).rows[0].environment, "certification");
  });

  it("official script import is separate from internal tests, and nothing is marked passed automatically", async () => {
    const imp = await call("POST", "/api/shift4/certification/script", { text: "L-001 | Authentication | Access token exchange\nL-002 | Device | EMV chip sale on the certification terminal" }, owner);
    assert.equal(imp.body.imported, 2);
    const c = (await call("GET", "/api/shift4/certification", undefined, owner)).body;
    assert.equal(c.tests.script.length, 2);
    assert.ok(c.tests.script.every((x: any) => x.manual.result === "not_run"));
    assert.equal(c.tests.script.find((x: any) => x.ref === "L-002").requiresDevice, true);
    assert.match(c.disclaimer, /do not constitute Shift4 certification/);
    assert.equal((await call("POST", "/api/shift4/certification/tests/script:L-001/record", { result: "passed", evidence: "" }, owner)).status, 400, "evidence required");
  });

  it("property isolation: another hotel's Shift4 transaction can't be seen or touched", async () => {
    const [org] = (await pg.query(`insert into organizations (name) values ('Other company') returning id`)).rows;
    const [p] = (await pg.query(`insert into properties (organization_id, code, name, timezone) values ($1, 'OTHER', 'Other hotel', 'America/Chicago') returning id`, [org.id])).rows;
    const [t] = (await pg.query(`insert into shift4_transactions (property_id, operation, invoice, status, environment, correlation_id) values ($1, 'sale', '0000000999', 'unknown', 'mock', 'x') returning id`, [p.id])).rows;
    assert.equal((await call("POST", `/api/shift4/transactions/${t.id}/reconcile`, {}, owner)).status, 404);
    const list = (await call("GET", "/api/shift4/transactions?tests=1", undefined, owner)).body;
    assert.ok(!list.some((x: any) => x.id === t.id));
  });

  it("disconnect the merchant: payments stop until reauthorized", async () => {
    assert.equal((await call("POST", "/api/shift4/disconnect", { environment: "certification", reason: "rotate" }, owner)).status, 200);
    assert.equal((await call("GET", "/api/shift4", undefined, owner)).body.tokens.certification.configured, false);
    const t = await call("POST", "/api/shift4/test-connection", {}, owner);
    assert.equal(t.body.ok, false);
    void OWNER_PW;
  });
});
