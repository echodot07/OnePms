/**
 * Offline fake of the Shift4 Developer Sandbox API, for automated tests and
 * the Test Center's "fake" runs. A transport function with no network code:
 * it only answers mock://shift4-sandbox URLs and can never reach Shift4.
 *
 * It follows the documented shapes (charge objects with objectType, status,
 * amount, currency, captured, card { last4, brand }; errors { type, code,
 * message, chargeId }; 402 for card errors; Idempotency-Key replays with
 * Idempotent-Replayed: true; events fetched by id). The event object shape
 * is TODO(SHIFT4-DOCS): { id, type, created, data } is assumed.
 */
import { randomBytes } from "node:crypto";
import { TransportError, type HttpReply, type Transport } from "../client.js";
import { FAKE_SANDBOX_URL, SANDBOX_URL, SECRET_KEY_RE, TEST_CARDS } from "./config.js";

/** The only secret key the fake accepts. Obviously fake; never a real Shift4 key. */
export const FAKE_SECRET_KEY = "sk_test_ONEPMSFAKEKEY000000";
export type FakeBehavior = "timeout" | "lost_response" | "http500" | "malformed" | "http400";

type Charge = { id: string; objectType: "charge"; created: number; amount: number; currency: string; captured: boolean; refunded: boolean; amountRefunded: number; status: "successful" | "failed"; card: { id: string; last4: string; brand: string; first6: string }; customerId?: string; failureCode?: string; failureMessage?: string };
const charges = new Map<string, Charge>();
const tokens = new Map<string, { number: string }>();
const customers = new Map<string, { id: string; email: string; defaultCardId: string; number: string }>();
const events = new Map<string, { id: string; objectType: "event"; type: string; created: number; data: unknown }>();
const replies = new Map<string, HttpReply>();
const queue: { b: FakeBehavior; path: string | null }[] = [];
let postCount = 0;

const rid = (p: string) => `${p}_${randomBytes(9).toString("hex")}`;
const now = () => Math.floor(Date.now() / 1000);
const json = (status: number, body: unknown): HttpReply => ({ status, body: JSON.stringify(body), headers: { "request-id": rid("req") } });
const err = (status: number, type: string, message: string, code?: string, chargeId?: string) => json(status, { error: { type, message, ...(code ? { code } : {}), ...(chargeId ? { chargeId } : {}) } });
const brandOf = (n: string) => (n.startsWith("4") ? "Visa" : n.startsWith("5") ? "Mastercard" : "Unknown");

/** The next POST (to `path`, when given) behaves like this. */
export const fakeSandboxNext = (b: FakeBehavior, path: string | null = null) => { queue.push({ b, path }); };
export const fakeSandboxReset = () => { queue.length = 0; };
export const fakeSandboxCharge = (id: string) => charges.get(id) ?? null;
/** Charges the fake holds for an amount (duplicate checks count these). */
export const fakeSandboxChargesFor = (amount: number) => [...charges.values()].filter((c) => c.amount === amount);
export const fakeSandboxEvents = () => [...events.values()];
export const fakeSandboxPostCount = () => postCount;
let clock = 0;
/** Events keep a copy of the object as it was (later changes don't rewrite history); created is strictly increasing. */
function emit(type: string, data: unknown) { clock = Math.max(clock + 1, now()); const e = { id: rid("evt"), objectType: "event" as const, type, created: clock, data: structuredClone(data) }; events.set(e.id, e); return e; }
/** Test helper: a dispute on a charge (CHARGE_DISPUTE_CREATED). */
export const fakeSandboxDispute = (chargeId: string) => emit("CHARGE_DISPUTE_CREATED", { objectType: "dispute", id: rid("dp"), charge: charges.get(chargeId) ?? { id: chargeId } });

export function fakeSandbox(): Transport {
  return async (r) => {
    // Automated tests also hand it requests addressed to https://api.shift4.com (standing in for HTTPS); it still has no network code.
    if (!r.url.startsWith(`${FAKE_SANDBOX_URL}/`) && !r.url.startsWith(`${SANDBOX_URL}/`)) throw new Error("The fake sandbox only answers sandbox requests");
    const url = new URL(r.url.replace(FAKE_SANDBOX_URL, "http://fake").replace(SANDBOX_URL, "http://fake"));
    const path = url.pathname;
    const key = Buffer.from(String(r.headers.authorization ?? "").replace(/^Basic /, ""), "base64").toString().replace(/:$/, "");
    if (!SECRET_KEY_RE.test(key) || key !== FAKE_SECRET_KEY) return err(401, "invalid_request", "Provided API key is invalid");
    let body: any = {};
    try { body = r.body ? JSON.parse(r.body) : {}; } catch { return err(400, "invalid_request", "Invalid JSON"); }

    if (r.method === "GET") {
      if (path === "/charges") return json(200, { list: [...charges.values()].slice(-Number(url.searchParams.get("limit") ?? 10)), hasMore: false });
      const ch = path.match(/^\/charges\/([^/]+)$/);
      if (ch) { const c = charges.get(ch[1]!); return c ? json(200, c) : err(404, "invalid_request", "Charge not found"); }
      const ev = path.match(/^\/events\/([^/]+)$/);
      if (ev) { const e = events.get(ev[1]!); return e ? json(200, e) : err(404, "invalid_request", "Event not found"); }
      return err(404, "invalid_request", "Unknown endpoint");
    }

    // POST: idempotent replay first (documented: same key → same answer, flagged as replayed).
    const idem = r.headers["Idempotency-Key"];
    if (idem && replies.has(idem)) { const prev = replies.get(idem)!; return { ...prev, headers: { ...prev.headers, "idempotent-replayed": "true" } }; }
    const qi = queue.findIndex((q) => q.path === null || q.path === path);
    const behavior = qi >= 0 ? queue.splice(qi, 1)[0]!.b : undefined;
    if (behavior === "timeout") throw new TransportError("timeout", "No answer from the fake sandbox");
    if (behavior === "http500") return json(500, { error: { type: "gateway_error", message: "Internal error (fake)" } });
    if (behavior === "http400") return err(400, "invalid_request", "Invalid request (fake)");
    postCount++;
    let out: HttpReply;

    if (path === "/tokens") {
      const n = String(body.number ?? "");
      if (!Object.values(TEST_CARDS).some((c) => c.number === n)) return err(400, "invalid_request", "Only Shift4 test cards work in the fake sandbox");
      const t = { id: rid("tok"), objectType: "token", created: now(), first6: n.slice(0, 6), last4: n.slice(-4), brand: brandOf(n), used: false };
      tokens.set(t.id, { number: n });
      out = json(200, t);
    } else if (path === "/customers") {
      const t = tokens.get(String(body.card ?? ""));
      if (!body.email || !t) return err(400, "invalid_request", "email and a card token are required");
      const c = { id: rid("cust"), email: String(body.email), defaultCardId: rid("card"), number: t.number };
      customers.set(c.id, c);
      out = json(200, { id: c.id, objectType: "customer", created: now(), email: c.email, defaultCardId: c.defaultCardId, cards: [{ id: c.defaultCardId, last4: t.number.slice(-4), brand: brandOf(t.number) }] });
    } else if (path === "/charges") {
      const amount = Number(body.amount), currency = String(body.currency ?? "");
      const number = body.customerId ? customers.get(String(body.customerId))?.number : tokens.get(String(body.card ?? ""))?.number;
      if (!Number.isInteger(amount) || amount <= 0 || !/^[A-Z]{3}$/.test(currency) || !number) return err(400, "invalid_request", "amount, currency and a card or customerId are required");
      const test = Object.values(TEST_CARDS).find((c) => c.number === number)!;
      const c: Charge = { id: rid("char"), objectType: "charge", created: now(), amount, currency, captured: body.captured !== false, refunded: false, amountRefunded: 0, status: "successful", card: { id: rid("card"), last4: number.slice(-4), brand: brandOf(number), first6: number.slice(0, 6) }, ...(body.customerId ? { customerId: String(body.customerId) } : {}) };
      if (test.expect !== "successful") {
        c.status = "failed"; c.captured = false; c.failureCode = test.expect; c.failureMessage = "The card was declined (fake)";
        charges.set(c.id, c); emit("CHARGE_FAILED", c);
        out = err(402, "card_error", c.failureMessage, test.expect, c.id);
      } else {
        charges.set(c.id, c); emit("CHARGE_SUCCEEDED", c);
        out = json(200, c);
      }
    } else if (/^\/charges\/[^/]+\/capture$/.test(path)) {
      const c = charges.get(path.split("/")[2]!);
      if (!c || c.status !== "successful") return err(400, "invalid_request", "Charge can't be captured");
      if (c.captured) return err(400, "invalid_request", "Charge is already captured");
      c.captured = true; emit("CHARGE_CAPTURED", c);
      out = json(200, c);
    } else if (path === "/refunds") {
      const c = charges.get(String(body.chargeId ?? ""));
      const amount = body.amount == null ? (c ? c.amount - c.amountRefunded : 0) : Number(body.amount);
      if (!c || c.status !== "successful") return err(400, "invalid_request", "Charge not found");
      if (!Number.isInteger(amount) || amount <= 0 || amount > c.amount - c.amountRefunded) return err(400, "invalid_request", "Refund amount must be less or equal to the current amount");
      c.amountRefunded += amount; c.refunded = c.amountRefunded === c.amount;
      const ref = { id: rid("re"), objectType: "refund", created: now(), amount, currency: c.currency, charge: c.id, status: "successful" };
      emit("CHARGE_REFUNDED", c);
      out = json(200, ref);
    } else {
      return err(404, "invalid_request", "Unknown endpoint");
    }
    if (idem) replies.set(idem, out);
    if (behavior === "lost_response") throw new TransportError("timeout", "The fake sandbox processed it, but the answer was lost");
    if (behavior === "malformed") return { status: 200, body: "<html>gateway hiccup</html>", headers: {} };
    return out;
  };
}
