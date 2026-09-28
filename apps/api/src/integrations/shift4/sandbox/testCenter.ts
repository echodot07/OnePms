/**
 * SHIFT4 DEVELOPER SANDBOX TEST CENTER. Two targets:
 * - "sandbox": Shift4's real sandbox (api.shift4.com) with the hotel's TEST keys.
 * - "fake": the offline fake sandbox (no network), for failures Shift4's
 *   sandbox can't be told to produce (timeouts, HTTP 500, broken answers).
 * Each test checks what OnePMS saved (transactions, errors, webhook events,
 * activity), not just the HTTP answer. Only Shift4's published test cards are used.
 *
 * Passing these tests does NOT mean OnePMS is Shift4 certified: the PMS
 * certification is a separate program run by a Shift4 API Analyst.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../../../mfa.js";
import type { Transport } from "../client.js";
import { sanitize } from "./config.js";
import { fakeSandboxChargesFor, fakeSandboxDispute, fakeSandboxEvents, fakeSandboxNext, fakeSandboxReset, type FakeBehavior } from "./fake.js";
import {
  assertKeyUsable, captureCharge, chargeCustomer, clientFor, createCustomer, createPayment, handleWebhook, reconcile, refundCharge, sandboxKeys, testConnection, type SbxCtx,
} from "./service.js";
import { createTestStay, TEST_STAY } from "../testStay.js";

export const SANDBOX_DISCLAIMER = "Passing Developer Sandbox tests does NOT mean OnePMS is Shift4 certified.";
export const TEST_CARD_NOTE = "Use only Shift4 official test card numbers.";
type Target = "sandbox" | "fake";
type Def = { key: string; section: string; label: string; sandbox: true | string; fake: true | string };
const FAKE_ONLY = "Shift4's sandbox can't be told to do this (no documented trigger); run it on the fake sandbox";
const PMS = "TODO(SHIFT4-PMS-CERTIFICATION): hotel-specific behaviour isn't in the developer sandbox; tested under PMS Certification";

export const SANDBOX_TESTS: Def[] = [
  { key: "sbx_auth_valid", section: "Authentication", label: "Valid test credentials", sandbox: true, fake: true },
  { key: "sbx_auth_invalid", section: "Authentication", label: "Invalid secret key", sandbox: true, fake: true },
  { key: "sbx_auth_missing", section: "Authentication", label: "Missing credentials", sandbox: true, fake: true },
  { key: "sbx_pay_visa", section: "Payments", label: "Successful Visa test ($1.00)", sandbox: true, fake: true },
  { key: "sbx_pay_decline", section: "Payments", label: "Declined card test", sandbox: true, fake: true },
  { key: "sbx_pay_authorization", section: "Payments", label: "Authorization", sandbox: true, fake: true },
  { key: "sbx_pay_capture", section: "Payments", label: "Capture", sandbox: true, fake: true },
  { key: "sbx_pay_sale", section: "Payments", label: "Sale", sandbox: true, fake: true },
  { key: "sbx_pay_refund", section: "Payments", label: "Refund", sandbox: true, fake: true },
  { key: "sbx_pay_void", section: "Payments", label: "Void", sandbox: "TODO(SHIFT4-DOCS): the developer API documents no void/cancel operation (refund is documented)", fake: "TODO(SHIFT4-DOCS): no documented void operation" },
  { key: "sbx_pay_lookup", section: "Payments", label: "Transaction lookup", sandbox: true, fake: true },
  { key: "sbx_pay_token", section: "Payments", label: "Tokenization", sandbox: true, fake: true },
  { key: "sbx_pay_card_on_file", section: "Payments", label: "Customer + card on file", sandbox: true, fake: true },
  { key: "sbx_hotel_checkin", section: "Hotel sandbox workflow", label: "Check-in hold $337 on a test reservation", sandbox: true, fake: true },
  { key: "sbx_hotel_checkout", section: "Hotel sandbox workflow", label: "Capture the hold at checkout (full amount)", sandbox: true, fake: true },
  { key: "sbx_hotel_extend", section: "Hotel sandbox workflow", label: "Extend stay +$79 (incremental authorization)", sandbox: PMS, fake: PMS },
  { key: "sbx_hotel_final", section: "Hotel sandbox workflow", label: "Capture a smaller final folio ($316 of $337)", sandbox: PMS, fake: PMS },
  { key: "sbx_fail_timeout", section: "Failures", label: "Timeout", sandbox: FAKE_ONLY, fake: true },
  { key: "sbx_fail_400", section: "Failures", label: "HTTP 400", sandbox: true, fake: true },
  { key: "sbx_fail_401", section: "Failures", label: "HTTP 401", sandbox: true, fake: true },
  { key: "sbx_fail_500", section: "Failures", label: "HTTP 500", sandbox: FAKE_ONLY, fake: true },
  { key: "sbx_fail_duplicate", section: "Failures", label: "Duplicate request", sandbox: true, fake: true },
  { key: "sbx_fail_malformed", section: "Failures", label: "Malformed response", sandbox: FAKE_ONLY, fake: true },
  { key: "sbx_fail_lost_webhook", section: "Failures", label: "Lost webhook (checked with Shift4 instead)", sandbox: true, fake: true },
  { key: "sbx_wh_succeeded", section: "Webhooks", label: "Payment succeeded", sandbox: true, fake: true },
  { key: "sbx_wh_failed", section: "Webhooks", label: "Payment failed", sandbox: true, fake: true },
  { key: "sbx_wh_refund", section: "Webhooks", label: "Refund event", sandbox: true, fake: true },
  { key: "sbx_wh_dispute", section: "Webhooks", label: "Dispute event", sandbox: "TODO(SHIFT4-DOCS): no documented way to open a dispute in the sandbox", fake: true },
  { key: "sbx_wh_duplicate", section: "Webhooks", label: "Duplicate webhook", sandbox: true, fake: true },
  { key: "sbx_wh_invalid", section: "Webhooks", label: "Invalid (forged) webhook", sandbox: true, fake: true },
  { key: "sbx_wh_replay", section: "Webhooks", label: "Replayed webhook", sandbox: true, fake: true },
  { key: "sbx_wh_out_of_order", section: "Webhooks", label: "Out-of-order webhook", sandbox: "Shift4 documents in-order delivery per webhook URL; order can't be forced here", fake: true },
];
export const SANDBOX_TEST_KEYS = SANDBOX_TESTS.map((t) => t.key);

type Check = { name: string; ok: boolean; detail?: string };
type Out = { checks: Check[]; blocked?: string; correlationId?: string | null; transactionId?: string | null; reservationId?: string | null; folioId?: string | null; shift4Id?: string | null };
type Ctx = SbxCtx & { target: Target; userId: string };

const key = () => `sbx-test-${randomUUID()}`;
const rows = (c: Ctx, id: string) => c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.propertyId, c.propertyId), eq(s.shift4SandboxTransactions.id, id)));
const errorsFor = (c: Ctx, txnId: string) => c.db.select().from(s.shift4Errors).where(and(eq(s.shift4Errors.propertyId, c.propertyId), eq(s.shift4Errors.sandboxTransactionId, txnId)));
const activityFor = (c: Ctx, corr: string) => c.db.select().from(s.shift4ActivityLogs).where(and(eq(s.shift4ActivityLogs.propertyId, c.propertyId), eq(s.shift4ActivityLogs.correlationId, corr)));
const noCardData = (v: unknown) => { const j = JSON.stringify(v); return !/\b4\d{15}\b/.test(j) && !/"cvc"\s*:\s*"\d/.test(j) && !/sk_test_[A-Za-z0-9]{6}/.test(j); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Real sandbox: wait (up to 25 s) for Shift4 to deliver a webhook about this charge. Fake: deliver the fake's events now. */
async function webhookFor(c: Ctx, chargeId: string, type: string) {
  if (c.target === "fake") {
    for (const e of fakeSandboxEvents().filter((x: any) => x.type === type && ((x.data as any)?.id === chargeId || (x.data as any)?.charge?.id === chargeId))) await handleWebhook(c, { id: e.id, type: e.type }, "fake");
  }
  for (let i = 0; i < (c.target === "fake" ? 1 : 25); i++) {
    const [ev] = await c.db.select().from(s.shift4SandboxWebhookEvents).where(and(eq(s.shift4SandboxWebhookEvents.propertyId, c.propertyId), eq(s.shift4SandboxWebhookEvents.objectId, chargeId), eq(s.shift4SandboxWebhookEvents.eventType, type)));
    if (ev) return ev;
    if (c.target === "sandbox") await sleep(1000);
  }
  return null;
}

async function scenario(t: Def, c: Ctx): Promise<Out> {
  const checks: Check[] = [];
  const ok = (name: string, cond: unknown, detail?: string) => checks.push({ name, ok: !!cond, ...(detail ? { detail } : {}) });
  const behave = (b: FakeBehavior, path: string) => fakeSandboxNext(b, path);
  const webhookReady = async () => c.target === "fake" || (await sandboxKeys(c.db, c.secrets, c.propertyId)).webhook.configured;
  const sale = (amountCents: number, card: "visa_success" | "visa_success_2" | "card_declined" = "visa_success", extra: object = {}) =>
    createPayment(c, { operation: "sale", amountCents, card, requestKey: key(), ...extra });

  switch (t.key) {
    case "sbx_auth_valid": {
      const r = await testConnection(c);
      for (const x of r.checks) ok(x.name, x.ok, x.detail);
      const acts = await activityFor(c, r.correlationId);
      ok("Call logged without the secret key", acts.length === 1 && noCardData(acts));
      return { checks, correlationId: r.correlationId };
    }
    case "sbx_auth_invalid": case "sbx_fail_401": {
      const wrong = `sk_test_${randomBytes(12).toString("hex")}`;
      const client = await clientFor(c, { keyOverride: wrong });
      const r = await client.listCharges();
      ok("Shift4 refused the wrong key (HTTP 401)", r.httpStatus === 401, r.message);
      ok("Reported as an authentication failure", r.errorKind === "auth_failure");
      const acts = await activityFor(c, client.correlationId);
      ok("The wrong key isn't in the log", acts.length === 1 && !JSON.stringify(acts).includes(wrong));
      return { checks, correlationId: client.correlationId };
    }
    case "sbx_auth_missing": {
      const refused = (k: string | null) => { try { assertKeyUsable(k); return false; } catch { return true; } };
      ok("No key: OnePMS refuses to call Shift4", refused(null));
      ok("A LIVE key is refused", refused(`sk_live_${"x".repeat(16)}`));
      ok("A malformed key is refused", refused("not-a-key"));
      return { checks };
    }
    case "sbx_pay_visa": case "sbx_pay_sale": case "sbx_pay_token": {
      const amount = t.key === "sbx_pay_visa" ? 100 : 1500;
      const { txn } = await sale(amount, t.key === "sbx_pay_sale" ? "visa_success_2" : "visa_success");
      ok("Charge successful (status checked, not just HTTP 200)", txn.status === "succeeded", txn.failureMessage ?? undefined);
      ok(`Amount ${(amount / 100).toFixed(2)} USD, captured`, txn.amountCents === amount && txn.captured === true);
      ok("Saved with brand + last 4 only", !!txn.cardLast4 && txn.cardLast4.length === 4 && noCardData(txn));
      const [tok] = await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.propertyId, c.propertyId), eq(s.shift4SandboxTransactions.requestKey, `${txn.requestKey}:token`)));
      if (t.key === "sbx_pay_token") {
        ok("Token created by Shift4", tok?.status === "created" && !!tok.shift4Id);
        ok("Token shown masked; no card number, CVC or expiry stored", !!tok?.reference?.startsWith("••••") && noCardData(tok));
      }
      const acts = await activityFor(c, txn.correlationId);
      ok("Every call logged, card number and CVC removed", acts.length >= 2 && noCardData(acts));
      return { checks, correlationId: txn.correlationId, transactionId: txn.id, shift4Id: txn.shift4Id };
    }
    case "sbx_pay_decline": {
      const { txn } = await sale(100, "card_declined");
      ok("Declined, not successful", txn.status === "failed");
      ok("Decline reason stored (code only, safe)", txn.failureCode === "card_declined", `${txn.failureCode}: ${txn.failureMessage}`);
      ok("Decline listed in Errors", (await errorsFor(c, txn.id)).some((e) => e.kind === "declined"));
      return { checks, correlationId: txn.correlationId, transactionId: txn.id, shift4Id: txn.shift4Id };
    }
    case "sbx_pay_authorization": case "sbx_pay_capture": case "sbx_hotel_checkin": case "sbx_hotel_checkout": {
      const hotel = t.key.startsWith("sbx_hotel");
      const stay = hotel ? await createTestStay(c.db, c.propertyId, c.userId, "SHIFT4 SANDBOX GUEST") : null;
      const amount = hotel ? TEST_STAY.authorizationCents : 2500;
      const { txn } = await createPayment(c, { operation: "authorization", amountCents: amount, card: "visa_success", requestKey: key(), ...(stay ? { reservationId: stay.reservation.id, folioId: stay.folio.id, guestId: stay.guest.id } : {}) });
      ok("Authorization successful and NOT captured", txn.status === "succeeded" && txn.captured === false, txn.failureMessage ?? undefined);
      ok(`Amount ${(amount / 100).toFixed(2)}${hotel ? " ($237 room + $100 security)" : ""}`, txn.amountCents === amount);
      ok("Shift4 charge id stored", !!txn.shift4Id);
      if (stay) ok("Linked to the test reservation, folio and guest", txn.reservationId === stay.reservation.id && txn.folioId === stay.folio.id && txn.guestId === stay.guest.id);
      if (t.key === "sbx_pay_authorization" || t.key === "sbx_hotel_checkin") return { checks, correlationId: txn.correlationId, transactionId: txn.id, shift4Id: txn.shift4Id, reservationId: stay?.reservation.id ?? null, folioId: stay?.folio.id ?? null };
      const cap = await captureCharge(c, txn.id, key());
      const [parent] = await rows(c, txn.id);
      ok("Capture successful for the authorized amount", cap.txn.status === "succeeded" && cap.txn.amountCents === amount, cap.txn.failureMessage ?? undefined);
      ok("Capture linked to the original authorization", cap.txn.parentId === txn.id && cap.txn.shift4Id === txn.shift4Id);
      ok("Original marked captured, kept (not replaced)", parent?.captured === true && parent.operation === "authorization");
      const again = await captureCharge(c, txn.id, key()).then(() => false, () => true);
      ok("A second capture is refused (no double charge)", again);
      return { checks, correlationId: cap.txn.correlationId, transactionId: cap.txn.id, shift4Id: txn.shift4Id, reservationId: stay?.reservation.id ?? null, folioId: stay?.folio.id ?? null };
    }
    case "sbx_pay_refund": {
      const { txn } = await sale(2000);
      const r = await refundCharge(c, txn.id, 500, key());
      const [orig] = await rows(c, txn.id);
      ok("Refund successful", r.txn.status === "succeeded", r.txn.failureMessage ?? undefined);
      ok("Refund linked to the original charge, $5.00", r.txn.parentId === txn.id && r.txn.amountCents === 500);
      ok("Original preserved; refunded total updated", orig?.status === "succeeded" && orig.amountCents === 2000 && orig.refundedCents === 500);
      const tooMuch = await refundCharge(c, txn.id, 1600, key()).then(() => false, () => true);
      ok("Refund above what's left is refused", tooMuch);
      const acts = await activityFor(c, r.txn.correlationId);
      ok("Refund in the audit log", acts.some((a) => a.operation === "refund"));
      return { checks, correlationId: r.txn.correlationId, transactionId: r.txn.id, shift4Id: txn.shift4Id };
    }
    case "sbx_pay_lookup": case "sbx_fail_lost_webhook": {
      const { txn } = await sale(300);
      if (t.key === "sbx_fail_lost_webhook") await c.db.update(s.shift4SandboxTransactions).set({ status: "unknown", needsReconciliation: true }).where(eq(s.shift4SandboxTransactions.id, txn.id));
      const r = await reconcile(c, txn.id);
      ok("Shift4 returned the charge", r.changed, r.message);
      ok("State copied from Shift4: successful, captured", r.txn.status === "succeeded" && r.txn.captured === true);
      if (t.key === "sbx_fail_lost_webhook") ok("No webhook needed: checked with Shift4, reconciliation cleared", !r.txn.needsReconciliation && !!r.txn.reconciledAt);
      return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: txn.shift4Id };
    }
    case "sbx_pay_card_on_file": {
      const cust = await createCustomer(c, { card: "visa_success", email: `sandbox-${randomBytes(4).toString("hex")}@example.com`, requestKey: key() });
      ok("Customer created with the card saved", cust.txn.status === "created" && !!cust.txn.shift4Id, cust.txn.failureMessage ?? undefined);
      if (cust.txn.status !== "created") return { checks, transactionId: cust.txn.id };
      const ch = await chargeCustomer(c, cust.txn.id, { amountCents: 700, requestKey: key() });
      ok("Charged the saved card without the card number", ch.txn.status === "succeeded", ch.txn.failureMessage ?? undefined);
      ok("Stored: customer reference masked, last 4 only", !!cust.txn.reference?.startsWith("••••") && noCardData([cust.txn, ch.txn]));
      return { checks, transactionId: ch.txn.id, correlationId: ch.txn.correlationId, shift4Id: ch.txn.shift4Id };
    }
    case "sbx_fail_timeout": case "sbx_fail_500": case "sbx_fail_malformed": {
      // Timeout = Shift4 processed the charge but the answer was lost; 500 = not processed; malformed = processed, unreadable answer.
      behave(t.key === "sbx_fail_timeout" ? "lost_response" : t.key === "sbx_fail_500" ? "http500" : "malformed", "/charges");
      const amount = 1000 + Math.floor(Math.random() * 8000);
      const before = fakeSandboxChargesFor(amount).length;
      const { txn } = await sale(amount);
      const acts = await activityFor(c, txn.correlationId);
      ok("Result is UNKNOWN / reconciliation required (never assumed paid or failed)", txn.status === "unknown" && txn.needsReconciliation);
      ok("Charge sent once; OnePMS did not retry by itself", acts.filter((a) => a.operation === "sale").length === 1);
      ok("Listed in Errors as needing a check", (await errorsFor(c, txn.id)).some((e) => e.retryable));
      const r = await reconcile(c, txn.id);
      ok("Check with Shift4 (same Idempotency-Key) settled it: successful", r.txn.status === "succeeded" && !r.txn.needsReconciliation, r.message);
      ok(t.key === "sbx_fail_500" ? "Shift4 hadn't processed it; processed once now" : "Shift4 answered from its record (replayed), not a new charge", t.key === "sbx_fail_500" ? r.replayed === false : r.replayed === true);
      ok("Exactly one charge exists at Shift4 (no double charge)", fakeSandboxChargesFor(amount).length - before === 1);
      return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: r.txn.shift4Id };
    }
    case "sbx_fail_400": {
      const client = await clientFor(c);
      const r = await client.createCharge({ amountCents: 0, currency: "USD", card: "tok_invalid", captured: true }, key());
      ok("Shift4 refused the invalid request (HTTP 400)", r.httpStatus === 400, r.message);
      ok("Reported as invalid request, nothing saved as paid", r.kind === "error" && r.errorKind === "invalid_request");
      return { checks, correlationId: client.correlationId };
    }
    case "sbx_fail_duplicate": {
      const requestKey = key();
      const first = await createPayment(c, { operation: "sale", amountCents: 1100, card: "visa_success", requestKey });
      const second = await createPayment(c, { operation: "sale", amountCents: 1100, card: "visa_success", requestKey });
      const all = await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.propertyId, c.propertyId), eq(s.shift4SandboxTransactions.requestKey, requestKey)));
      ok("Second request blocked by OnePMS", second.duplicate && second.txn.id === first.txn.id);
      ok("One financial transaction", all.length === 1);
      ok("Duplicate prevention logged", (await errorsFor(c, first.txn.id)).some((e) => e.kind === "duplicate_prevented"));
      // And at Shift4: the same Idempotency-Key is answered from Shift4's record, not charged again.
      const client = await clientFor(c);
      const body = JSON.parse(c.secrets.open(first.txn.requestEnc!));
      const replay = await client.createCharge(body, `${requestKey}:charge`);
      ok("Same Idempotency-Key at Shift4: same charge, marked replayed", replay.kind === "ok" && replay.json?.id === first.txn.shift4Id && replay.replayed, replay.replayed ? "Idempotent-Replayed: true" : replay.message);
      return { checks, correlationId: first.txn.correlationId, transactionId: first.txn.id, shift4Id: first.txn.shift4Id };
    }
    case "sbx_wh_succeeded": case "sbx_wh_failed": case "sbx_wh_duplicate": case "sbx_wh_replay": {
      if (!(await webhookReady())) return { checks, blocked: "Set up the webhook first (Webhooks tab → Create webhook URL, then add it in the Shift4 dashboard)" };
      const failed = t.key === "sbx_wh_failed";
      const { txn } = await sale(failed ? 200 : 400, failed ? "card_declined" : "visa_success");
      const type = failed ? "CHARGE_FAILED" : "CHARGE_SUCCEEDED";
      const ev = txn.shift4Id ? await webhookFor(c, txn.shift4Id, type) : null;
      ok(`${type} webhook received`, !!ev, ev ? undefined : "None arrived. Check the webhook URL in the Shift4 dashboard, or use Check with Shift4 (lost webhook)");
      if (!ev) return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: txn.shift4Id };
      ok("Verified by fetching the event from Shift4", ev.verified && ev.status === "processed", ev.error ?? undefined);
      ok("Linked to the OnePMS transaction", ev.transactionId === txn.id);
      if (t.key === "sbx_wh_duplicate" || t.key === "sbx_wh_replay") {
        const again = await handleWebhook(c, { id: ev.eventId, type }, t.key === "sbx_wh_replay" ? "replay-test" : "duplicate-test");
        const [row] = await c.db.select().from(s.shift4SandboxWebhookEvents).where(eq(s.shift4SandboxWebhookEvents.id, ev.id));
        ok(t.key === "sbx_wh_replay" ? "Replayed event not processed again" : "Duplicate delivery not processed again", again.status === "duplicate" && again.httpStatus === 200);
        ok("Stored once, delivery count raised", (row?.deliveryCount ?? 0) >= 2);
      }
      return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: txn.shift4Id };
    }
    case "sbx_wh_refund": case "sbx_wh_out_of_order": {
      if (!(await webhookReady())) return { checks, blocked: "Set up the webhook first (Webhooks tab)" };
      const { txn } = await sale(900);
      const r = await refundCharge(c, txn.id, 900, key());
      ok("Refund successful", r.txn.status === "succeeded");
      if (t.key === "sbx_wh_out_of_order") {
        // Deliver the refund event before the (older) success event.
        const evs = fakeSandboxEvents().filter((e: any) => (e.data?.id ?? e.data?.charge?.id) === txn.shift4Id);
        const refundEv = evs.find((e) => e.type === "CHARGE_REFUNDED")!, okEv = evs.find((e) => e.type === "CHARGE_SUCCEEDED")!;
        await handleWebhook(c, { id: refundEv.id, type: refundEv.type }, "fake");
        const late = await handleWebhook(c, { id: okEv.id, type: okEv.type }, "fake");
        const [row] = await rows(c, txn.id);
        ok("Older event arriving late is ignored", late.status === "ignored", late.message);
        ok("Transaction keeps the newer state (fully refunded)", row?.refundedCents === 900);
        return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: txn.shift4Id };
      }
      const ev = txn.shift4Id ? await webhookFor(c, txn.shift4Id, "CHARGE_REFUNDED") : null;
      ok("CHARGE_REFUNDED webhook received and verified", !!ev?.verified && ev.status === "processed", ev?.error ?? (ev ? undefined : "None arrived"));
      const [row] = await rows(c, txn.id);
      ok("Refunded total matches", row?.refundedCents === 900);
      return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: txn.shift4Id };
    }
    case "sbx_wh_dispute": {
      const { txn } = await sale(600);
      const e = fakeSandboxDispute(txn.shift4Id!);
      const r = await handleWebhook(c, { id: e.id, type: e.type }, "fake");
      const [ev] = await c.db.select().from(s.shift4SandboxWebhookEvents).where(and(eq(s.shift4SandboxWebhookEvents.propertyId, c.propertyId), eq(s.shift4SandboxWebhookEvents.eventId, e.id)));
      ok("Dispute event verified and processed", r.status === "processed" && !!ev?.verified, r.message);
      ok("Linked to the disputed charge", ev?.transactionId === txn.id);
      return { checks, transactionId: txn.id, correlationId: txn.correlationId, shift4Id: txn.shift4Id };
    }
    case "sbx_wh_invalid": {
      const forged = `evt_forged${randomBytes(8).toString("hex")}`;
      const r = await handleWebhook(c, { id: forged, type: "CHARGE_SUCCEEDED", data: { id: "char_x", status: "successful" } }, "forged-test");
      const [ev] = await c.db.select().from(s.shift4SandboxWebhookEvents).where(and(eq(s.shift4SandboxWebhookEvents.propertyId, c.propertyId), eq(s.shift4SandboxWebhookEvents.eventId, forged)));
      ok("Forged event rejected (Shift4 has no such event)", r.status === "rejected" && r.httpStatus === 400, r.message);
      ok("Stored as rejected, not verified, nothing changed", ev?.status === "rejected" && !ev.verified && !ev.transactionId);
      ok("Only the event id was trusted; the body's data was ignored", !JSON.stringify(ev?.payloadSanitized ?? {}).includes("char_x"));
      return { checks };
    }
  }
  return { checks, blocked: "Not available" };
}

/** Runs one sandbox test and records the result (mode "sandbox" or "sandbox_fake"). */
export async function runSandboxTest(o: { db: Db; secrets: SecretBox; propertyId: string; userId: string; key: string; target: Target; transport?: Transport }) {
  const t = SANDBOX_TESTS.find((x) => x.key === o.key);
  if (!t) throw new Error("Unknown test");
  const started = Date.now();
  const avail = o.target === "fake" ? t.fake : t.sandbox;
  let out: Out;
  if (avail !== true) out = { checks: [], blocked: avail };
  else {
    const c: Ctx = { db: o.db, secrets: o.secrets, propertyId: o.propertyId, userId: o.userId, fake: o.target === "fake", target: o.target, ...(o.transport ? { transport: o.transport } : {}) };
    if (o.target === "fake") fakeSandboxReset();
    try {
      if (o.target === "sandbox" && !(await sandboxKeys(o.db, o.secrets, o.propertyId)).secretKey && t.key !== "sbx_auth_missing") out = { checks: [], blocked: "Add the Shift4 TEST secret key first (Sandbox tab)" };
      else out = await scenario(t, c);
    } catch (e: any) { out = { checks: [{ name: "Test ran", ok: false, detail: String(e?.message ?? e) }] }; }
    finally { if (o.target === "fake") fakeSandboxReset(); }
  }
  const result = out.blocked ? "blocked" : out.checks.length && out.checks.every((x) => x.ok) ? "passed" : "failed";
  const [run] = await o.db.insert(s.shift4CertificationRuns).values({
    propertyId: o.propertyId, testKey: t.key, mode: o.target === "fake" ? "sandbox_fake" : "sandbox", result,
    details: sanitize({ checks: out.checks, ...(out.blocked ? { blocked: out.blocked } : {}), sandboxTransactionId: out.transactionId ?? null, shift4Id: out.shift4Id ?? null }) as any,
    correlationId: out.correlationId ?? null, reservationId: out.reservationId ?? null, folioId: out.folioId ?? null, durationMs: Date.now() - started, createdBy: o.userId,
  }).returning();
  return run!;
}
