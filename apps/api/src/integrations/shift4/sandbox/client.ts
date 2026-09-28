/**
 * Shift4DeveloperSandboxClient: the dev.shift4.com test-mode API
 * (https://api.shift4.com). Separate from Shift4PmsCertificationClient: its
 * own host, its own authentication (HTTP Basic, secret key as username) and
 * its own answer rules. Nothing is shared with the PMS client except the
 * HTTPS transport (certificate checks always on).
 *
 * Rules:
 * - A charge counts as successful only when the answer is a charge object
 *   (objectType "charge") with status "successful" and the amount and
 *   currency asked for. HTTP 200 alone proves nothing.
 * - Every POST carries an Idempotency-Key, so Shift4 itself never processes
 *   the same OnePMS request twice.
 * - Money calls are never retried automatically. A timeout, HTTP 5xx or an
 *   unreadable answer is UNKNOWN until someone checks with Shift4.
 */
import { randomUUID } from "node:crypto";
import { TransportError, type HttpReply, type Transport, type TransportRequest } from "../client.js";
import { assertSandboxUrl, FAKE_SANDBOX_URL, sanitize, SandboxBlocked, SANDBOX_URL } from "./config.js";

export type SandboxActivity = {
  operation: string; method: string; path: string; amountCents: number | null; httpStatus: number | null; result: string; durationMs: number;
  requestSanitized: unknown; responseSanitized: unknown; correlationId: string; shift4RequestId: string | null; idempotentReplayed: boolean;
};
export type SandboxReply = {
  /** ok = 2xx with JSON; declined = 402 card error; error = other 4xx; unknown = no/5xx/unreadable answer. */
  kind: "ok" | "declined" | "error" | "unknown";
  httpStatus: number | null;
  json: any;
  error: { type: string | null; code: string | null; message: string; chargeId: string | null } | null;
  replayed: boolean;
  /** Plain-English problem for the Errors list. */
  errorKind: string | null;
  message: string;
};

export class Shift4DeveloperSandboxClient {
  readonly correlationId: string;
  constructor(private o: { secretKey: string; fake: boolean; transport: Transport; timeoutMs?: number; correlationId?: string; onActivity?: (a: SandboxActivity) => Promise<void> | void }) {
    this.correlationId = o.correlationId ?? randomUUID();
  }

  private async send(operation: string, method: TransportRequest["method"], path: string, body: object | null, idempotencyKey: string | null, amountCents: number | null): Promise<SandboxReply> {
    const url = `${this.o.fake ? FAKE_SANDBOX_URL : SANDBOX_URL}${path}`;
    assertSandboxUrl(url, this.o.fake);
    const headers: Record<string, string> = {
      accept: "application/json", authorization: `Basic ${Buffer.from(`${this.o.secretKey}:`).toString("base64")}`, "user-agent": "OnePMS",
      ...(body ? { "content-type": "application/json" } : {}), ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    };
    const req: TransportRequest = { method, url, headers, timeoutMs: this.o.timeoutMs ?? 30_000, ...(body ? { body: JSON.stringify(body) } : {}) };
    const started = Date.now();
    let reply: HttpReply | null = null;
    let failure: any = null;
    try { reply = await this.o.transport(req); } catch (e) { failure = e; }
    let json: any = null;
    let readable = false;
    if (reply) { try { json = JSON.parse(reply.body); readable = true; } catch { /* unreadable */ } }
    const h = reply?.headers ?? {};
    const replayed = String(h["idempotent-replayed"] ?? "").toLowerCase() === "true";
    await this.o.onActivity?.({
      operation, method, path: path.replace(/\/(tok|card|cust)_[A-Za-z0-9]+/g, "/$1_…"), amountCents, httpStatus: reply?.status ?? null, durationMs: Date.now() - started,
      result: failure ? (failure instanceof TransportError ? failure.kind : "error") : `HTTP ${reply!.status}${replayed ? " (replayed)" : ""}`,
      // Headers are never logged: the Authorization header holds the secret key.
      requestSanitized: sanitize({ method, path, idempotencyKey: idempotencyKey ?? undefined, body: body ?? undefined }),
      responseSanitized: failure ? { error: String(failure?.message ?? failure) } : readable ? sanitize(json) : { unreadable: reply!.body.slice(0, 200) },
      correlationId: this.correlationId, shift4RequestId: h["request-id"] ?? h["x-request-id"] ?? null, idempotentReplayed: replayed,
    });

    if (failure) {
      if (failure instanceof SandboxBlocked) return { kind: "error", httpStatus: null, json: null, error: null, replayed: false, errorKind: "blocked", message: failure.message };
      const kind = failure instanceof TransportError ? failure.kind : "network";
      return { kind: "unknown", httpStatus: null, json: null, error: null, replayed: false, errorKind: kind === "timeout" ? "timeout" : kind === "tls" ? "tls" : "communication", message: String(failure?.message ?? failure) };
    }
    const r = reply!;
    if (r.status >= 500) return { kind: "unknown", httpStatus: r.status, json, error: null, replayed, errorKind: "http_5xx", message: `Shift4 answered HTTP ${r.status}; the result isn't known` };
    if (!readable) return { kind: "unknown", httpStatus: r.status, json: null, error: null, replayed, errorKind: "unknown_result", message: "Shift4's answer couldn't be read; the result isn't known" };
    const e = json?.error;
    const error = e ? { type: e.type ?? null, code: e.code ?? null, message: String(e.message ?? `HTTP ${r.status}`), chargeId: e.chargeId ?? null } : null;
    if (r.status === 401 || r.status === 403) return { kind: "error", httpStatus: r.status, json, error, replayed, errorKind: "auth_failure", message: `Shift4 refused the secret key (HTTP ${r.status}${error ? `: ${error.message}` : ""})` };
    if (r.status === 402) return { kind: "declined", httpStatus: r.status, json, error, replayed, errorKind: "declined", message: `Declined${error?.code ? ` (${error.code})` : ""}: ${error?.message ?? "card error"}` };
    if (r.status === 429) return { kind: "error", httpStatus: r.status, json, error, replayed, errorKind: "rate_limited", message: "Shift4 says too many requests. Wait and try again." };
    if (r.status >= 400) return { kind: "error", httpStatus: r.status, json, error, replayed, errorKind: "invalid_request", message: `Shift4 refused the request (HTTP ${r.status}${error ? `: ${error.message}` : ""})` };
    return { kind: "ok", httpStatus: r.status, json, error: null, replayed, errorKind: null, message: `HTTP ${r.status}` };
  }

  /** Authenticated read with no side effects: GET /charges?limit=1 (documented list, limit 1–100). */
  listCharges() { return this.send("test_connection", "GET", "/charges?limit=1", null, null, null); }
  /** TODO(SHIFT4-DOCS): token fields confirmed only by the SDK (number, expMonth, expYear, cvc). Test cards only. */
  createToken(card: { number: string; expMonth: string; expYear: string; cvc: string }, idem: string) { return this.send("token", "POST", "/tokens", card, idem, null); }
  /** POST /charges. captured:false = authorization; true (default) = sale. `card` is a token id. */
  createCharge(p: { amountCents: number; currency: string; card?: string; customerId?: string; captured: boolean; description?: string }, idem: string) {
    return this.send(p.captured ? "sale" : "authorization", "POST", "/charges", {
      amount: p.amountCents, currency: p.currency, captured: p.captured, ...(p.card ? { card: p.card } : {}), ...(p.customerId ? { customerId: p.customerId } : {}), ...(p.description ? { description: p.description } : {}),
    }, idem, p.amountCents);
  }
  /** POST /charges/{id}/capture (the full authorized amount; TODO(SHIFT4-DOCS): a smaller capture amount isn't documented). */
  captureCharge(chargeId: string, idem: string, amountCents: number | null) { return this.send("capture", "POST", `/charges/${encodeURIComponent(chargeId)}/capture`, {}, idem, amountCents); }
  retrieveCharge(chargeId: string) { return this.send("retrieve", "GET", `/charges/${encodeURIComponent(chargeId)}`, null, null, null); }
  /** POST /refunds { chargeId, amount } (amount optional = full). */
  createRefund(chargeId: string, amountCents: number, idem: string) { return this.send("refund", "POST", "/refunds", { chargeId, amount: amountCents }, idem, amountCents); }
  /** POST /customers { email, card } (email required). */
  createCustomer(email: string, cardToken: string, idem: string) { return this.send("customer", "POST", "/customers", { email, card: cardToken }, idem, null); }
  /** GET /events/{id}: the documented way to trust a webhook. */
  retrieveEvent(eventId: string) { return this.send("webhook_verify", "GET", `/events/${encodeURIComponent(eventId)}`, null, null, null); }
}

/** A charge answer that proves success: charge object, "successful", the amount and currency asked for. */
export function chargeSucceeded(r: SandboxReply, amountCents: number, currency: string, captured: boolean) {
  const c = r.json;
  if (r.kind !== "ok" || !c) return { ok: false, why: r.message };
  if (c.objectType !== "charge" || typeof c.id !== "string") return { ok: false, why: "The answer wasn't a charge" };
  if (c.status !== "successful") return { ok: false, why: `Charge status is ${c.status ?? "missing"}` };
  if (Number(c.amount) !== amountCents) return { ok: false, why: `Amount ${c.amount} doesn't match ${amountCents}` };
  if (String(c.currency ?? "").toUpperCase() !== currency.toUpperCase()) return { ok: false, why: `Currency ${c.currency} doesn't match ${currency}` };
  if (!!c.captured !== captured) return { ok: false, why: captured ? "The charge isn't captured" : "The charge was captured, not just authorized" };
  return { ok: true, why: "" };
}
