/**
 * Shift4 Developer Sandbox (test keys, api.shift4.com): keys server-only and
 * encrypted, never returned or logged; auth; payments, decline, capture,
 * refund, retrieval, tokenization, card on file; duplicate prevention;
 * unknown results settled with the same Idempotency-Key; webhooks verified by
 * fetching the event (valid, forged, duplicate, replayed, out of order);
 * tenant/property isolation; RBAC; host allowlists; no CVV or card number stored.
 * Shift4 is stood in for by the offline fake sandbox: nothing leaves this computer.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import { assertSandboxUrl, SandboxBlocked, SANDBOX_URL } from "../src/integrations/shift4/sandbox/config.js";
import { assertAllowedUrl, Shift4Blocked } from "../src/integrations/shift4/config.js";
import { FAKE_SECRET_KEY, fakeSandbox, fakeSandboxChargesFor, fakeSandboxEvents, fakeSandboxNext } from "../src/integrations/shift4/sandbox/fake.js";
import type { Transport } from "../src/integrations/shift4/client.js";

delete process.env.SHIFT4_DEV_SECRET_KEY;
delete process.env.SHIFT4_DEV_MODE;
delete process.env.SHIFT4_SANDBOX_SECRET_KEY;
delete process.env.SHIFT4_SANDBOX_MODE;
// Keys are per hotel: a server-wide key must be ignored.
process.env.SHIFT4_DEV_SECRET_KEY = "sk_test_SERVERWIDEKEY000001";
process.env.SHIFT4_DEV_PUBLIC_KEY = "pk_test_PUBLICKEYFROMENV01";

/** Stands in for https://api.shift4.com and records every request. */
const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
const inner = fakeSandbox();
const transport: Transport = async (r) => { seen.push({ url: r.url, headers: r.headers, ...(r.body ? { body: r.body } : {}) }); return inner(r); };

const { call, owner, pg } = await testHotel("2026-10-01", { shift4SandboxTransport: transport });
let n = 0;
const key = () => `sbx-${++n}-${Date.now()}`;
let manager: string;
let desk: string;
const CARD_NUMBERS = ["4242424242424242", "4012000100000007", "4916018475814056"];

const dbText = async () => {
  let all = "";
  for (const t of ["shift4_sandbox_settings", "shift4_sandbox_transactions", "shift4_sandbox_webhook_events", "shift4_activity_logs", "shift4_errors", "shift4_certification_runs", "audit_log"]) all += JSON.stringify((await pg.query(`select * from ${t}`)).rows);
  return all;
};
const pay = (body: object) => call("POST", "/api/shift4/sandbox/payments", { requestKey: key(), ...body }, owner);

before(async () => {
  const roles = (await call("GET", "/api/roles", undefined, owner)).body;
  for (const [role, email] of [["Manager", "sbx-mgr@example.com"], ["Front Desk", "sbx-fd@example.com"]] as const) {
    await call("POST", "/api/users", { email, displayName: role, roleId: roles.find((x: any) => x.name === role).id, password: "long enough pass 1" }, owner);
  }
  manager = (await call("POST", "/api/auth/login", { email: "sbx-mgr@example.com", password: "long enough pass 1" })).cookie!;
  desk = (await call("POST", "/api/auth/login", { email: "sbx-fd@example.com", password: "long enough pass 1" })).cookie!;
});

describe("Shift4 Developer Sandbox", () => {
  it("missing credentials: shown as Missing, no call to Shift4", async () => {
    const st = (await call("GET", "/api/shift4/sandbox", undefined, owner)).body;
    assert.equal(st.secretKey.configured, false);
    assert.equal(st.environment, "TEST MODE");
    const before = seen.length;
    const r = await call("POST", "/api/shift4/sandbox/test-connection", {}, owner);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /secret key missing/i);
    assert.equal(seen.length, before, "nothing sent without a key");
  });

  it("keys are per hotel: server-wide keys are ignored; a saved public key is never returned", async () => {
    let st = (await call("GET", "/api/shift4/sandbox", undefined, owner)).body;
    assert.equal(st.publicKey.configured, false);
    assert.equal(st.secretKey.configured, false);
    const r = await call("PUT", "/api/shift4/sandbox/keys", { publicKey: "pk_test_HOTELPUBLICKEY0001" }, owner);
    assert.equal(r.status, 200);
    st = (await call("GET", "/api/shift4/sandbox", undefined, owner)).body;
    assert.equal(st.publicKey.configured, true);
    assert.equal(st.publicKey.source, "saved");
    assert.ok(!JSON.stringify(st).includes("pk_test_HOTELPUBLICKEY0001"));
  });

  it("live and malformed secret keys are refused; a test key is stored encrypted and never returned", async () => {
    assert.equal((await call("PUT", "/api/shift4/sandbox/keys", { secretKey: "sk_live_ABCDEFGHIJKLMNOP" }, owner)).status, 400);
    assert.equal((await call("PUT", "/api/shift4/sandbox/keys", { secretKey: "hello" }, owner)).status, 400);
    const r = await call("PUT", "/api/shift4/sandbox/keys", { secretKey: FAKE_SECRET_KEY }, owner);
    assert.equal(r.status, 200);
    assert.equal(r.body.secretKey.configured, true);
    assert.ok(!JSON.stringify(r.body).includes(FAKE_SECRET_KEY));
    const st = (await call("GET", "/api/shift4/sandbox", undefined, owner)).body;
    assert.equal(st.secretKey.source, "saved");
    assert.ok(st.secretKey.hint.startsWith("••••"));
    assert.ok(!JSON.stringify(st).includes(FAKE_SECRET_KEY));
    const [row] = (await pg.query("select secret_key_enc from shift4_sandbox_settings")).rows;
    assert.ok(row.secret_key_enc.startsWith("v1.") && !row.secret_key_enc.includes(FAKE_SECRET_KEY), "encrypted at rest");
  });

  it("valid sandbox auth: api.shift4.com, HTTP Basic with the secret key, safe result", async () => {
    const r = await call("POST", "/api/shift4/sandbox/test-connection", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.deepEqual(r.body.checks.map((c: any) => c.ok), [true, true, true, true]);
    const last = seen.at(-1)!;
    assert.ok(last.url.startsWith(`${SANDBOX_URL}/charges`));
    assert.equal(last.headers.authorization, `Basic ${Buffer.from(`${FAKE_SECRET_KEY}:`).toString("base64")}`);
    assert.ok(!JSON.stringify(r.body).includes(FAKE_SECRET_KEY));
    assert.ok(seen.every((x) => x.url.startsWith(`${SANDBOX_URL}/`)), "only api.shift4.com is ever called");
  });

  it("invalid sandbox auth: Shift4 refuses a wrong key (HTTP 401)", async () => {
    const r = await call("POST", "/api/shift4/sandbox/tests/sbx_auth_invalid/run", { target: "sandbox" }, owner);
    assert.equal(r.body.result, "passed", JSON.stringify(r.body.details));
  });

  it("$1.00 sale succeeds; saved with brand + last 4 only", async () => {
    const r = await pay({ operation: "sale", amountCents: 100, card: "visa_success" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.txn.status, "succeeded");
    assert.equal(r.body.txn.captured, true);
    assert.equal(r.body.txn.cardLast4, "4242");
    assert.ok(r.body.txn.shift4Id);
    assert.equal(r.body.txn.requestEnc, undefined, "the encrypted request never leaves the server");
    const list = (await call("GET", "/api/shift4/sandbox/transactions", undefined, owner)).body;
    assert.ok(list.every((t: any) => !("requestEnc" in t)), "the encrypted request never leaves the server");
  });

  it("decline: stored as failed with the code, listed in Errors", async () => {
    const r = await pay({ operation: "sale", amountCents: 200, card: "card_declined" });
    assert.equal(r.body.txn.status, "failed");
    assert.equal(r.body.txn.failureCode, "card_declined");
    const errs = (await call("GET", "/api/shift4/errors?show=open&tests=1", undefined, owner)).body;
    assert.ok(errs.some((e: any) => e.kind === "declined"));
  });

  it("authorization → capture; a second capture is refused", async () => {
    const a = await pay({ operation: "authorization", amountCents: 33700, card: "visa_success" });
    assert.equal(a.body.txn.status, "succeeded");
    assert.equal(a.body.txn.captured, false);
    const c = await call("POST", `/api/shift4/sandbox/transactions/${a.body.txn.id}/capture`, { requestKey: key() }, owner);
    assert.equal(c.body.txn.status, "succeeded");
    assert.equal(c.body.txn.parentId, a.body.txn.id);
    assert.equal((await call("POST", `/api/shift4/sandbox/transactions/${a.body.txn.id}/capture`, { requestKey: key() }, owner)).status, 409);
  });

  it("refund links to the original; original kept; over-refund refused", async () => {
    const sale = await pay({ operation: "sale", amountCents: 2000, card: "visa_success" });
    const r = await call("POST", `/api/shift4/sandbox/transactions/${sale.body.txn.id}/refund`, { amountCents: 500, requestKey: key() }, owner);
    assert.equal(r.body.txn.status, "succeeded");
    assert.equal(r.body.txn.parentId, sale.body.txn.id);
    const [orig] = (await pg.query("select status, amount_cents, refunded_cents from shift4_sandbox_transactions where id = $1", [sale.body.txn.id])).rows;
    assert.deepEqual([orig.status, Number(orig.amount_cents), Number(orig.refunded_cents)], ["succeeded", 2000, 500]);
    assert.equal((await call("POST", `/api/shift4/sandbox/transactions/${sale.body.txn.id}/refund`, { amountCents: 1600, requestKey: key() }, owner)).status, 400);
  });

  it("retrieval: Check with Shift4 copies the charge's state", async () => {
    const sale = await pay({ operation: "sale", amountCents: 300, card: "visa_success" });
    const r = await call("POST", `/api/shift4/sandbox/transactions/${sale.body.txn.id}/check`, {}, owner);
    assert.equal(r.body.changed, true);
    assert.equal(r.body.txn.status, "succeeded");
  });

  it("tokenization and card on file", async () => {
    const t = await call("POST", "/api/shift4/sandbox/tests/sbx_pay_token/run", { target: "sandbox" }, owner);
    assert.equal(t.body.result, "passed", JSON.stringify(t.body.details));
    const cust = await call("POST", "/api/shift4/sandbox/customers", { card: "visa_success", requestKey: key() }, owner);
    assert.equal(cust.body.txn.status, "created");
    const ch = await call("POST", `/api/shift4/sandbox/customers/${cust.body.txn.id}/charge`, { amountCents: 700, requestKey: key() }, owner);
    assert.equal(ch.body.txn.status, "succeeded");
  });

  it("duplicate payment: the same request key never reaches Shift4 twice", async () => {
    const requestKey = key();
    const before = fakeSandboxChargesFor(1111).length;
    const a = await call("POST", "/api/shift4/sandbox/payments", { operation: "sale", amountCents: 1111, card: "visa_success", requestKey }, owner);
    const b = await call("POST", "/api/shift4/sandbox/payments", { operation: "sale", amountCents: 1111, card: "visa_success", requestKey }, owner);
    assert.equal(b.body.duplicate, true);
    assert.equal(b.body.txn.id, a.body.txn.id);
    assert.equal(fakeSandboxChargesFor(1111).length - before, 1);
    const [{ n: rows }] = (await pg.query("select count(*)::int n from shift4_sandbox_transactions where request_key = $1", [requestKey])).rows;
    assert.equal(rows, 1);
  });

  it("lost answer: UNKNOWN, not retried; checked with the same Idempotency-Key → one charge", async () => {
    fakeSandboxNext("lost_response", "/charges");
    const before = fakeSandboxChargesFor(4321).length;
    const r = await pay({ operation: "sale", amountCents: 4321, card: "visa_success" });
    assert.equal(r.body.txn.status, "unknown");
    assert.equal(r.body.txn.needsReconciliation, true);
    const c = await call("POST", `/api/shift4/sandbox/transactions/${r.body.txn.id}/check`, {}, owner);
    assert.equal(c.body.txn.status, "succeeded", JSON.stringify(c.body));
    assert.equal(c.body.replayed, true);
    assert.equal(fakeSandboxChargesFor(4321).length - before, 1, "never charged twice");
  });

  it("Test Center: every fake-sandbox test passes or is blocked with a reason", async () => {
    const r = await call("POST", "/api/shift4/sandbox/tests/run-all", { target: "fake" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const failed = (await pg.query("select test_key, details from shift4_certification_runs where mode = 'sandbox_fake' and result = 'failed'")).rows;
    assert.equal(r.body.failed, 0, JSON.stringify(failed));
    assert.ok(r.body.passed >= 25);
    const tests = (await call("GET", "/api/shift4/sandbox/tests", undefined, owner)).body;
    assert.match(tests.disclaimer, /does NOT mean OnePMS is Shift4 certified/);
    assert.equal(tests.results.find((t: any) => t.key === "sbx_pay_void").fakeRun.result, "blocked");
  });

  describe("webhooks", () => {
    let url: string;
    let token: string;
    it("webhook URL is shown once; only its hash is stored", async () => {
      const r = await call("POST", "/api/shift4/sandbox/webhook-url", {}, owner);
      assert.equal(r.status, 200);
      url = new URL(r.body.url).pathname;
      token = url.split("/").pop()!;
      const st = (await call("GET", "/api/shift4/sandbox", undefined, owner)).body;
      assert.equal(st.webhook.configured, true);
      assert.ok(!JSON.stringify(st).includes(token));
      assert.ok(!(await dbText()).includes(token));
    });

    it("valid webhook: verified by fetching the event, linked to the charge; duplicate not processed twice", async () => {
      const sale = await pay({ operation: "sale", amountCents: 555, card: "visa_success" });
      const ev = fakeSandboxEvents().find((e: any) => e.type === "CHARGE_SUCCEEDED" && e.data.id === sale.body.txn.shift4Id)!;
      const r = await call("POST", url, { id: ev.id, type: ev.type });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status, "processed");
      assert.ok(seen.some((x) => x.url === `${SANDBOX_URL}/events/${ev.id}`), "event fetched back from Shift4");
      const again = await call("POST", url, { id: ev.id, type: ev.type });
      assert.equal(again.body.status, "duplicate");
      const list = (await call("GET", "/api/shift4/sandbox/webhooks", undefined, owner)).body;
      const row = list.find((e: any) => e.eventId === ev.id);
      assert.equal(row.transactionId, sale.body.txn.id);
      assert.equal(row.deliveryCount, 2);
      assert.equal(row.verified, true);
    });

    it("forged webhook (unknown event id) is rejected; the body's data is ignored", async () => {
      const r = await call("POST", url, { id: "evt_forged_123456", type: "CHARGE_SUCCEEDED", data: { id: "char_fake", status: "successful" } });
      assert.equal(r.status, 400);
      assert.equal(r.body.status, "rejected");
    });

    it("wrong URL token: 404, nothing stored", async () => {
      const before = (await pg.query("select count(*)::int n from shift4_sandbox_webhook_events")).rows[0].n;
      const r = await call("POST", "/api/integrations/shift4/sandbox/webhooks/not-the-right-token-at-all-000", { id: "evt_abc", type: "CHARGE_SUCCEEDED" });
      assert.equal(r.status, 404);
      assert.equal((await pg.query("select count(*)::int n from shift4_sandbox_webhook_events")).rows[0].n, before);
    });
  });

  it("RBAC: Front Desk can't use the sandbox; Manager can view but not change keys", async () => {
    assert.equal((await call("POST", "/api/shift4/sandbox/payments", { operation: "sale", amountCents: 100, card: "visa_success", requestKey: key() }, desk)).status, 403);
    assert.equal((await call("PUT", "/api/shift4/sandbox/keys", { secretKey: FAKE_SECRET_KEY }, manager)).status, 403);
    assert.equal((await call("POST", "/api/shift4/sandbox/webhook-url", {}, manager)).status, 403);
    assert.equal((await call("POST", "/api/shift4/sandbox/clear", { confirm: "CLEAR SANDBOX" }, manager)).status, 403);
  });

  it("tenant and property isolation: another company's sandbox charge can't be seen or touched", async () => {
    const [org] = (await pg.query(`insert into organizations (name) values ('Other company') returning id`)).rows;
    const [p] = (await pg.query(`insert into properties (organization_id, code, name, timezone) values ($1, 'OTHERCO', 'Other company hotel', 'America/New_York') returning id`, [org.id])).rows;
    const [t] = (await pg.query(`insert into shift4_sandbox_transactions (property_id, kind, operation, shift4_id, request_key, amount_cents, status, correlation_id) values ($1, 'charge', 'sale', 'char_other', 'other-1', 100, 'succeeded', 'x') returning id`, [p.id])).rows;
    assert.equal((await call("POST", `/api/shift4/sandbox/transactions/${t.id}/check`, {}, owner)).status, 404);
    assert.equal((await call("POST", `/api/shift4/sandbox/transactions/${t.id}/refund`, { amountCents: 50, requestKey: key() }, owner)).status, 404);
    const list = (await call("GET", "/api/shift4/sandbox/transactions", undefined, owner)).body;
    assert.ok(!list.some((x: any) => x.id === t.id));
  });

  it("host allowlists: sandbox never reaches the PMS hosts; the PMS client never reaches the sandbox host", () => {
    assert.throws(() => assertSandboxUrl("https://api.shift4api.net/api/rest/v1/charges", false), SandboxBlocked);
    assert.throws(() => assertSandboxUrl("https://api.shift4test.com/api/rest/v1/charges", false), SandboxBlocked);
    assert.throws(() => assertSandboxUrl("http://api.shift4.com/charges", false), SandboxBlocked);
    assert.throws(() => assertSandboxUrl("https://api.shift4.com.evil.example/charges", false), SandboxBlocked);
    assert.throws(() => assertSandboxUrl("https://api.shift4.com/charges", true), SandboxBlocked, "the fake can't be pointed at Shift4");
    assert.doesNotThrow(() => assertSandboxUrl("https://api.shift4.com/charges", false));
    assert.throws(() => assertAllowedUrl("certification", "https://api.shift4.com/charges"), Shift4Blocked);
    assert.throws(() => assertAllowedUrl("production", "https://api.shift4.com/charges"), Shift4Blocked);
    assert.ok(!seen.some((x) => /shift4test|shift4api/.test(x.url)), "sandbox keys never sent to the certification or production host");
  });

  it("no secret key, CVC or card number anywhere in the database or logs", async () => {
    const all = await dbText();
    assert.ok(!all.includes(FAKE_SECRET_KEY), "secret key");
    for (const n of CARD_NUMBERS) assert.ok(!all.includes(n), `card number ${n}`);
    assert.ok(!/"cvc":\s*"\d/.test(all), "CVC");
    assert.ok(!all.includes("pk_test_HOTELPUBLICKEY0001"), "public key");
    assert.ok(!all.includes("sk_test_SERVERWIDEKEY000001"), "server-wide key never used");
  });

  it("clear sandbox test data (Owner, typed confirmation)", async () => {
    assert.equal((await call("POST", "/api/shift4/sandbox/clear", { confirm: "yes" }, owner)).status, 400);
    const r = await call("POST", "/api/shift4/sandbox/clear", { confirm: "CLEAR SANDBOX" }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.transactions > 0);
    assert.equal((await call("GET", "/api/shift4/sandbox/transactions", undefined, owner)).body.length, 0);
  });
});
