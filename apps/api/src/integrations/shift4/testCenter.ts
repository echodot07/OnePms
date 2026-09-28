/**
 * Shift4 Test Center. Two modes:
 * - MOCK: against the fake Shift4 (never a real host). Each test runs the
 *   real OnePMS Shift4 code path and then checks what was saved in the
 *   database (transactions, errors, activity), not just the answer.
 * - CERTIFICATION: against https://api.shift4test.com only, with the
 *   hotel's certification Access Token. Tests that need Shift4's test
 *   triggers or a certification terminal are BLOCKED until those exist.
 *
 * Internal results are NOT Shift4 certification: only the API Analyst's
 * official test script, completed and approved by Shift4, is.
 * Test transactions are marked is_test and never touch folios or reports.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../../mfa.js";
import { sanitize, type Shift4Environment } from "./config.js";
import { Shift4Client, httpsTransport, type Transport } from "./client.js";
import { mockInvoice, mockLookupDown, mockNext, mockReset, type MockBehavior } from "./mock.js";
import { createTestStay, TEST_STAY } from "./testStay.js";
import { activeToken, activityWriter, ensureMockToken, ensureShift4Connection, Shift4Processor } from "./processor.js";

export type TestResult = "passed" | "failed" | "blocked";
type Def = { key: string; section: string; label: string; device?: boolean; mock: boolean; certification: boolean | "blocked"; blockedWhy?: string };

const TRIGGERS = "Needs Shift4's certification test triggers (TODO(SHIFT4-DOCS): Test Server Triggers)";
const TERMINAL = "Needs the certification terminal Shift4 provides (Devices tab)";
export const TESTS: Def[] = [
  { key: "auth_exchange", section: "Authentication", label: "Access Token Exchange", mock: true, certification: "blocked", blockedWhy: "Run it from Connection → Exchange Access Token (needs the certification Auth Token); the result is recorded here" },
  { key: "auth_call", section: "Authentication", label: "Authenticated API call", mock: true, certification: true },
  { key: "auth_invalid_token", section: "Authentication", label: "Invalid token refused", mock: true, certification: true },
  { key: "auth_revoked", section: "Authentication", label: "Revoked token handling", mock: true, certification: "blocked", blockedWhy: "Shift4 must revoke a test token (ask the API Analyst)" },
  { key: "pay_authorization", section: "Transactions", label: "Authorization", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_capture", section: "Transactions", label: "Capture", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_sale", section: "Transactions", label: "Sale", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_refund", section: "Transactions", label: "Refund", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_void", section: "Transactions", label: "Void", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_lookup", section: "Transactions", label: "Retrieve transaction / invoice", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_incremental", section: "Transactions", label: "Incremental authorization", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "pay_card_on_file", section: "Transactions", label: "Card on file (GTV token)", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_auth", section: "Device tests", label: "Card-present authorization", device: true, mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_sale", section: "Device tests", label: "Card-present sale", device: true, mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_emv", section: "Device tests", label: "EMV (chip)", device: true, mock: false, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_contactless", section: "Device tests", label: "Contactless", device: true, mock: false, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_customer_cancel", section: "Device tests", label: "Customer cancels on the terminal", device: true, mock: false, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_timeout", section: "Device tests", label: "Device timeout", device: true, mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_offline", section: "Device tests", label: "Device offline", device: true, mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "dev_signature", section: "Device tests", label: "Signature", device: true, mock: false, certification: "blocked", blockedWhy: `${TERMINAL}; TODO(SHIFT4-DOCS): Commerce Engine signature capture` },
  { key: "dev_prompt", section: "Device tests", label: "Prompt confirmation", device: true, mock: false, certification: "blocked", blockedWhy: `${TERMINAL}; TODO(SHIFT4-DOCS): Commerce Engine prompts` },
  { key: "dev_status", section: "Device tests", label: "Device status", device: true, mock: false, certification: "blocked", blockedWhy: `${TERMINAL}; TODO(SHIFT4-DOCS): Commerce Engine device status request` },
  { key: "dev_receipt", section: "Device tests", label: "Print receipt", device: true, mock: false, certification: "blocked", blockedWhy: `${TERMINAL}; TODO(SHIFT4-DOCS): Commerce Engine receipt printing` },
  { key: "hotel_checkin", section: "Hotel workflow", label: "Check-in authorization (room + tax + security)", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_security", section: "Hotel workflow", label: "Security deposit authorization ($100)", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_extend", section: "Hotel workflow", label: "Extend stay: incremental authorization", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_checkout", section: "Hotel workflow", label: "Checkout capture", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_refund", section: "Hotel workflow", label: "Refund after checkout", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_void", section: "Hotel workflow", label: "Void a same-day payment", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_card_on_file", section: "Hotel workflow", label: "Card-on-file charge", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_no_show", section: "Hotel workflow", label: "No-show charge (simulation, card on file)", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "hotel_cancel", section: "Hotel workflow", label: "Cancellation charge (simulation, card on file)", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "fail_decline", section: "Error handling", label: "Decline", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
  { key: "fail_timeout", section: "Error handling", label: "Timeout (not processed)", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
  { key: "fail_http500", section: "Error handling", label: "HTTP 500", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
  { key: "fail_lost_response", section: "Error handling", label: "Lost response (processed)", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
  { key: "fail_malformed", section: "Error handling", label: "Malformed response", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
  { key: "fail_duplicate", section: "Error handling", label: "Duplicate transaction prevention", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "fail_partial", section: "Error handling", label: "Partial approval", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
  { key: "fail_invalid_token", section: "Error handling", label: "Invalid Access Token", mock: true, certification: true },
  { key: "fail_device_offline", section: "Error handling", label: "Device offline", mock: true, certification: "blocked", blockedWhy: TERMINAL },
  { key: "fail_unknown", section: "Error handling", label: "Unknown result (Shift4 can't be asked yet)", mock: true, certification: "blocked", blockedWhy: TRIGGERS },
];
export const TEST_KEYS = TESTS.map((t) => t.key);

type Check = { name: string; ok: boolean; detail?: string };
type Ctx = { db: Db; secrets: SecretBox; propertyId: string; userId: string; env: Shift4Environment; real: Transport };

const card = { cardBrand: "VISA", cardLast4: "1111" };
const key = () => `test-${randomUUID()}`;

async function txnsOf(db: Db, propertyId: string, invoice: string | null) {
  if (!invoice) return [];
  return db.select().from(s.shift4Transactions).where(and(eq(s.shift4Transactions.propertyId, propertyId), eq(s.shift4Transactions.invoice, invoice))).orderBy(s.shift4Transactions.createdAt);
}
async function lastTxn(db: Db, propertyId: string) {
  const [t] = await db.select().from(s.shift4Transactions).where(eq(s.shift4Transactions.propertyId, propertyId)).orderBy(desc(s.shift4Transactions.createdAt)).limit(1);
  return t ?? null;
}
async function errorsFor(db: Db, transactionId: string) {
  return db.select().from(s.shift4Errors).where(eq(s.shift4Errors.transactionId, transactionId));
}
async function activityFor(db: Db, correlationId: string) {
  return db.select().from(s.shift4ActivityLogs).where(eq(s.shift4ActivityLogs.correlationId, correlationId));
}

/** One scenario. Payments go through Shift4Processor exactly like a folio payment (marked as test). */
type Out = { checks: Check[]; transactionId?: string | null; correlationId?: string | null; blocked?: string; reservationId?: string | null; folioId?: string | null };

/** Hotel workflow tests run on a new TEST reservation (SHIFT4 TEST GUEST, 3 nights x $79) and its folio. */
async function scenario(t: Def, c: Ctx): Promise<Out> {
  const stay = t.section === "Hotel workflow" && c.env === "mock" ? await createTestStay(c.db, c.propertyId, c.userId, "SHIFT4 TEST GUEST") : null;
  const out = await scenarioOn(t, c, stay?.folio.id ?? null);
  if (stay) {
    const links = out.transactionId ? await c.db.select().from(s.shift4TransactionLinks).where(eq(s.shift4TransactionLinks.transactionId, out.transactionId)) : [];
    out.checks.push({ name: "Linked to the test reservation and folio", ok: links.some((l) => l.reservationId === stay.reservation.id && l.folioId === stay.folio.id) });
    out.reservationId = stay.reservation.id;
    out.folioId = stay.folio.id;
  }
  return out;
}

async function scenarioOn(t: Def, c: Ctx, folioId: string | null): Promise<Out> {
  const p = new Shift4Processor(c.db, c.secrets, c.real);
  const base = { propertyId: c.propertyId, userId: c.userId, isTest: true, ...card, ...(folioId ? { folioId } : {}) };
  const checks: Check[] = [];
  const ok = (name: string, cond: boolean, detail?: string) => checks.push({ name, ok: !!cond, ...(detail ? { detail } : {}) });
  const behave = (b: MockBehavior) => { if (c.env === "mock") mockNext(b); };
  const tokenRow = () => (c.env === "mock" ? ensureMockToken(c.db, c.secrets, c.propertyId) : activeToken(c.db, c.secrets, c.propertyId, c.env));

  switch (t.key) {
    case "auth_exchange": {
      const client = new Shift4Client({ environment: "mock", accessToken: null, timeoutMs: 5000, transport: c.real, onActivity: activityWriter(c.db, { propertyId: c.propertyId, environment: "mock", userId: c.userId, isTest: true }) });
      const { mockShift4 } = await import("./mock.js");
      const good = await new Shift4Client({ environment: "mock", accessToken: null, timeoutMs: 5000, transport: mockShift4(), onActivity: activityWriter(c.db, { propertyId: c.propertyId, environment: "mock", userId: c.userId, isTest: true }), correlationId: client.correlationId })
        .exchangeAccessToken("MOCK-AUTH-TOKEN", (await import("./config.js")).MOCK_CLIENT_GUID);
      ok("Access Token received", good.ok);
      const logs = await activityFor(c.db, client.correlationId);
      ok("Exchange logged", logs.length === 1);
      ok("Auth Token and Access Token never in the log", !JSON.stringify(logs).includes("MOCK-AUTH-TOKEN") && (!good.ok || !JSON.stringify(logs).includes(good.accessToken)));
      const bad = await new Shift4Client({ environment: "mock", accessToken: null, timeoutMs: 5000, transport: mockShift4() }).exchangeAccessToken("INVALID", "wrong-guid");
      ok("A bad Auth Token is refused", !bad.ok);
      return { checks, correlationId: client.correlationId };
    }
    case "auth_call": case "auth_invalid_token": case "fail_invalid_token": {
      const tok = await tokenRow();
      if (!tok) return { checks, blocked: `No ${c.env} Access Token (Connection tab)` };
      const { mockShift4 } = await import("./mock.js");
      const transport = c.env === "mock" ? mockShift4() : c.real;
      const client = new Shift4Client({ environment: c.env, accessToken: t.key === "auth_call" ? tok.accessToken : "definitely-not-a-valid-token", timeoutMs: 20_000, transport, onActivity: activityWriter(c.db, { propertyId: c.propertyId, environment: c.env, userId: c.userId, isTest: true }) });
      const r = await client.lookup("0000000000");
      if (t.key === "auth_call") ok("Shift4 accepted the Access Token", r.responseCode !== "HTTP401" && r.responseCode !== "HTTP403" && r.errorKind !== "communication" && r.errorKind !== "tls", r.responseText);
      else ok("Shift4 refused the invalid token", r.responseCode === "HTTP401" || r.responseCode === "HTTP403", r.responseText);
      const logs = await activityFor(c.db, client.correlationId);
      ok("Call logged with the token masked", logs.length === 1 && !JSON.stringify(logs).includes(tok.accessToken));
      return { checks, correlationId: client.correlationId };
    }
    case "auth_revoked": {
      const tok = await tokenRow();
      if (!tok) return { checks, blocked: "No mock Access Token" };
      behave("revoke_token");
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 1000 });
      const tx = await lastTxn(c.db, c.propertyId);
      ok("Payment refused", r.status === "error");
      ok("Error recorded as token_revoked", !!tx && (await errorsFor(c.db, tx.id)).some((e) => e.kind === "token_revoked"));
      const [row] = await c.db.select().from(s.shift4MerchantTokens).where(eq(s.shift4MerchantTokens.id, tok.row.id));
      ok("Access Token marked revoked", !!row?.revokedAt);
      const next = await p.sale({ ...base, idempotencyKey: key(), amountCents: 1000 });
      ok("Next payment asks to reauthorize (no silent retry)", next.status === "error" && next.responseCode === "NO_TOKEN");
      // Put the mock connection back for the other tests.
      await c.db.delete(s.shift4MerchantTokens).where(and(eq(s.shift4MerchantTokens.propertyId, c.propertyId), eq(s.shift4MerchantTokens.environment, "mock")));
      await ensureMockToken(c.db, c.secrets, c.propertyId);
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "pay_authorization": case "dev_auth": case "hotel_checkin": case "hotel_security": {
      const amount = t.key === "hotel_checkin" ? TEST_STAY.authorizationCents : t.key === "hotel_security" ? TEST_STAY.securityCents : 12500; // $237 room + $100 security = $337
      const r = await p.authorize({ ...base, idempotencyKey: key(), amountCents: amount });
      const [tx] = await txnsOf(c.db, c.propertyId, r.processorReference);
      ok("Approved (response code checked, not just HTTP 200)", r.status === "approved" && r.responseCode === "A", r.responseMessage);
      ok("Saved as an approved authorization", tx?.status === "approved" && tx.operation === "authorization" && tx.amountCents === amount);
      ok("Card token saved encrypted, masked for display", !!tx?.tokenEnc && !!tx.tokenRef?.startsWith("••••"));
      const readable = tx ? JSON.stringify({ ...tx, tokenEnc: undefined }) : ""; // tokenEnc is ciphertext (random letters and digits)
      ok("No card number or CVV stored", !!tx && !/\b\d{13,19}\b/.test(readable) && !/"(cvv|cvc|cardNumber)"/i.test(readable));
      ok("Card-present through the station terminal", t.key !== "dev_auth" || !!(await activityFor(c.db, tx?.correlationId ?? "")).some((a) => JSON.stringify(a.requestSanitized).includes("terminalId")));
      if (c.env === "mock") ok("Fake Shift4 holds the right amount", mockInvoice(r.processorReference ?? "")?.authTotalCents === amount);
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "pay_capture": case "hotel_checkout": case "pay_incremental": case "hotel_extend": {
      const auth = await p.authorize({ ...base, idempotencyKey: key(), amountCents: 33700 });
      if (auth.status !== "approved") { ok("Authorization first", false, auth.responseMessage); return { checks }; }
      let authorized = 33700;
      if (t.key !== "pay_capture") {
        const inc = await p.incrementalAuthorize({ ...base, idempotencyKey: key(), amountCents: 7900, parentReference: auth.processorReference });
        ok("Incremental authorization approved on the same invoice", inc.status === "approved" && inc.processorReference === auth.processorReference, inc.responseMessage);
        authorized += 7900;
        if (c.env === "mock") ok("Fake Shift4 now holds $416.00 (not a new unrelated charge)", mockInvoice(auth.processorReference ?? "")?.authTotalCents === authorized);
      }
      if (t.key === "pay_incremental" || t.key === "hotel_extend") {
        const txs = await txnsOf(c.db, c.propertyId, auth.processorReference);
        ok("Saved: authorization + incremental, same invoice", txs.map((x) => x.operation).join(",") === "authorization,incremental");
        return { checks, transactionId: txs.at(-1)?.id ?? null, correlationId: txs.at(-1)?.correlationId ?? null };
      }
      const final = t.key === "hotel_checkout" ? TEST_STAY.checkoutCents : 30000; // checkout: final folio $316
      const cap = await p.capture({ ...base, idempotencyKey: key(), amountCents: final, parentReference: auth.processorReference });
      const txs = await txnsOf(c.db, c.propertyId, auth.processorReference);
      const capRow = txs.find((x) => x.operation === "capture");
      ok("Capture approved for the final amount", cap.status === "approved" && capRow?.amountCents === final, cap.responseMessage);
      ok("Unused authorization is not refunded or reversed automatically (TODO(SHIFT4-DOCS))", !txs.some((x) => x.operation === "void" || x.operation === "refund"));
      if (c.env === "mock") ok("Fake Shift4 captured exactly the final amount", mockInvoice(auth.processorReference ?? "")?.capturedCents === final);
      return { checks, transactionId: capRow?.id ?? null, correlationId: capRow?.correlationId ?? null };
    }
    case "pay_sale": case "dev_sale": case "pay_refund": case "hotel_refund": case "pay_void": case "hotel_void": case "pay_lookup": case "pay_card_on_file": case "hotel_card_on_file": case "hotel_no_show": case "hotel_cancel": {
      const sale = await p.sale({ ...base, idempotencyKey: key(), amountCents: 15000 });
      const [saleRow] = await txnsOf(c.db, c.propertyId, sale.processorReference);
      ok("Sale approved", sale.status === "approved", sale.responseMessage);
      ok("Sale saved with last 4 only", saleRow?.cardLast4 === "1111" && !JSON.stringify(saleRow).match(/\d{13,19}/));
      if (t.key === "pay_sale" || t.key === "dev_sale") return { checks, transactionId: saleRow?.id ?? null, correlationId: saleRow?.correlationId ?? null };
      if (t.key === "pay_refund" || t.key === "hotel_refund") {
        const ref = await p.refund({ ...base, idempotencyKey: key(), amountCents: 5000, parentReference: sale.processorReference });
        const [refRow] = await txnsOf(c.db, c.propertyId, ref.processorReference);
        ok("Refund approved to the same card (its saved token)", ref.status === "approved" && refRow?.operation === "refund" && refRow.parentInvoice === sale.processorReference, ref.responseMessage);
        return { checks, transactionId: refRow?.id ?? null, correlationId: refRow?.correlationId ?? null };
      }
      if (t.key === "pay_void" || t.key === "hotel_void") {
        const v = await p.void({ ...base, idempotencyKey: key(), amountCents: 15000, parentReference: sale.processorReference });
        const rows = await txnsOf(c.db, c.propertyId, sale.processorReference);
        ok("Void approved on the sale's invoice", v.status === "approved" && rows.some((x) => x.operation === "void" && x.status === "approved"), v.responseMessage);
        if (c.env === "mock") ok("Fake Shift4 shows the invoice voided", mockInvoice(sale.processorReference ?? "")?.voided === true);
        return { checks, transactionId: rows.at(-1)?.id ?? null, correlationId: rows.at(-1)?.correlationId ?? null };
      }
      if (t.key === "pay_lookup") {
        const tok = await tokenRow();
        const { mockShift4 } = await import("./mock.js");
        const client = new Shift4Client({ environment: c.env, accessToken: tok!.accessToken, timeoutMs: 20_000, transport: c.env === "mock" ? mockShift4() : c.real, onActivity: activityWriter(c.db, { propertyId: c.propertyId, environment: c.env, userId: c.userId, isTest: true }) });
        const l = await client.lookup(sale.processorReference!);
        ok("Invoice information returned for the sale", l.status === "approved" && l.invoice === sale.processorReference, l.responseText);
        return { checks, transactionId: saleRow?.id ?? null, correlationId: client.correlationId };
      }
      // Card on file: charge again with the saved token, no terminal.
      const tok = sale.token!;
      const again = await p.sale({ ...base, idempotencyKey: key(), amountCents: TEST_STAY.nightlyCents, token: tok }); // card on file / no-show / cancellation: one night $79
      const [row] = await txnsOf(c.db, c.propertyId, again.processorReference);
      const acts = await activityFor(c.db, row?.correlationId ?? "");
      ok("Card-on-file charge approved", again.status === "approved", again.responseMessage);
      ok("Sent the GTV token (masked in the log), no terminal", acts.some((a) => JSON.stringify(a.requestSanitized).includes("token")) && !JSON.stringify(acts).includes(tok) && !acts.some((a) => JSON.stringify(a.requestSanitized).includes("terminalId")));
      return { checks, transactionId: row?.id ?? null, correlationId: row?.correlationId ?? null };
    }
    case "fail_decline": {
      behave("decline");
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 2000 });
      const tx = await lastTxn(c.db, c.propertyId);
      ok("Declined, not approved", r.status === "declined");
      ok("Saved as declined with an error", tx?.status === "declined" && (await errorsFor(c.db, tx.id)).some((e) => e.kind === "declined"));
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "fail_timeout": case "dev_timeout": {
      behave("timeout");
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 2000 });
      const tx = await lastTxn(c.db, c.propertyId);
      const acts = await activityFor(c.db, tx?.correlationId ?? "");
      ok("Result is UNKNOWN (never assumed approved or declined)", r.status === "unknown");
      ok("Marked: reconciliation required", !!tx?.needsReconciliation);
      ok("Shift4 was asked about the invoice (lookup), payment not re-sent", acts.map((a) => a.operation).join(",") === "sale,lookup");
      ok("Listed as a retryable (lookup-only) error", !!tx && (await errorsFor(c.db, tx.id)).some((e) => e.kind === "timeout" && e.retryable));
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "fail_http500": case "fail_malformed": case "fail_lost_response": {
      behave(t.key === "fail_http500" ? "http500" : t.key === "fail_malformed" ? "malformed" : "lost_response");
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 2000 });
      const tx = await lastTxn(c.db, c.propertyId);
      const acts = await activityFor(c.db, tx?.correlationId ?? "");
      ok("Invoice looked up before deciding", acts.some((a) => a.operation === "lookup"));
      ok("Payment sent only once", acts.filter((a) => a.operation === "sale").length === 1);
      if (t.key === "fail_http500") ok("HTTP 500 (not processed) stays UNKNOWN for reconciliation", r.status === "unknown" && !!tx?.needsReconciliation);
      else ok("Processed at Shift4: confirmed APPROVED by the lookup", r.status === "approved" && tx?.status === "approved" && /confirmed by invoice lookup/.test(tx.responseText ?? ""));
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "dev_offline": case "fail_device_offline": {
      behave("device_offline");
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 2000 });
      const tx = await lastTxn(c.db, c.propertyId);
      ok("Refused: device unavailable", r.status === "error");
      ok("Error kind device_unavailable", !!tx && (await errorsFor(c.db, tx.id)).some((e) => e.kind === "device_unavailable"));
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "fail_duplicate": {
      const k = key();
      const first = await p.sale({ ...base, idempotencyKey: k, amountCents: 3000 });
      const second = await p.sale({ ...base, idempotencyKey: k, amountCents: 3000 });
      const rows = await c.db.select().from(s.shift4Transactions).where(and(eq(s.shift4Transactions.propertyId, c.propertyId), eq(s.shift4Transactions.requestKey, `sale:${k}`)));
      ok("Same request sent twice: one Shift4 transaction", rows.length === 1 && first.processorReference === second.processorReference);
      ok("Duplicate recorded", (await errorsFor(c.db, rows[0]!.id)).some((e) => e.kind === "duplicate_prevented"));
      return { checks, transactionId: rows[0]?.id ?? null, correlationId: rows[0]?.correlationId ?? null };
    }
    case "fail_unknown": {
      behave("lost_response");
      if (c.env === "mock") mockLookupDown(1);
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 2600 });
      const tx = await lastTxn(c.db, c.propertyId);
      const acts = await activityFor(c.db, tx?.correlationId ?? "");
      ok("Stays UNKNOWN / reconciliation required while Shift4 can't be asked", r.status === "unknown" && !!tx?.needsReconciliation);
      ok("Payment sent once, never re-sent", acts.filter((a) => a.operation === "sale").length === 1);
      const tok = await tokenRow();
      const { mockShift4 } = await import("./mock.js");
      const later = await new Shift4Client({ environment: c.env, accessToken: tok!.accessToken, timeoutMs: 5000, transport: c.env === "mock" ? mockShift4() : c.real }).lookup(tx!.invoice!);
      ok("Checking later finds it approved at Shift4 (so it must not be charged again)", later.status === "approved", later.responseText);
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
    case "fail_partial": {
      behave("partial");
      const r = await p.sale({ ...base, idempotencyKey: key(), amountCents: 10000 });
      const tx = await lastTxn(c.db, c.propertyId);
      ok("Partial approval is not treated as paid", r.status !== "approved");
      ok("Saved as partial, needs a staff decision", tx?.status === "partial" && tx.needsReconciliation && tx.approvedCents === 5000);
      return { checks, transactionId: tx?.id ?? null, correlationId: tx?.correlationId ?? null };
    }
  }
  return { checks, blocked: "Not available" };
}

/** Runs one test in MOCK or CERTIFICATION and records the result. */
export async function runTest(o: { db: Db; secrets: SecretBox; propertyId: string; userId: string; key: string; mode: "mock" | "certification"; real?: Transport }) {
  const t = TESTS.find((x) => x.key === o.key);
  if (!t) throw new Error("Unknown test");
  const conn = await ensureShift4Connection(o.db, o.propertyId);
  const started = Date.now();
  let result: TestResult;
  let details: any;
  let out: Awaited<ReturnType<typeof scenario>> | null = null;
  if (o.mode === "certification" && conn.environment !== "certification") { result = "blocked"; details = { blocked: "Switch the connection to CERTIFICATION first" }; }
  else if (o.mode === "certification" && t.certification !== true) { result = "blocked"; details = { blocked: t.blockedWhy ?? "Not runnable automatically" }; }
  else if (o.mode === "mock" && !t.mock) { result = "blocked"; details = { blocked: "Needs a real terminal; can't be simulated" }; }
  else if (o.mode === "mock" && conn.environment !== "mock") { result = "blocked"; details = { blocked: "Mock tests run only while the connection is in MOCK" }; }
  else {
    if (o.mode === "mock") mockReset();
    try { out = await scenario(t, { db: o.db, secrets: o.secrets, propertyId: o.propertyId, userId: o.userId, env: o.mode, real: o.mode === "mock" ? (await import("./mock.js")).mockShift4() : o.real ?? httpsTransport }); }
    catch (e: any) { out = { checks: [{ name: "Test ran", ok: false, detail: String(e?.message ?? e) }] }; }
    finally { if (o.mode === "mock") mockReset(); }
    result = out.blocked ? "blocked" : out.checks.length && out.checks.every((c) => c.ok) ? "passed" : "failed";
    details = { checks: out.checks, ...(out.blocked ? { blocked: out.blocked } : {}) };
  }
  const [run] = await o.db.insert(s.shift4CertificationRuns).values({
    propertyId: o.propertyId, testKey: t.key, mode: o.mode, result, details: sanitize(details), correlationId: out?.correlationId ?? null,
    shift4TransactionId: out?.transactionId ?? null, reservationId: out?.reservationId ?? null, folioId: out?.folioId ?? null, durationMs: Date.now() - started, createdBy: o.userId,
  }).returning();
  return run!;
}
