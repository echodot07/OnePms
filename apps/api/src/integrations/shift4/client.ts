/**
 * Shift4 REST client (not certified). One instance per hotel + environment.
 *
 * Documented (Quick Start guide): the URLs, the Access Token Exchange with
 * Client GUID + Auth Token, the four headers, and the operations
 * (authorize, capture, sale, refund, invoice information, void, incremental).
 * Public paths and common schemas come from Shift4's Payments Platform REST
 * OpenAPI. Hotel/Commerce Engine terminal details that depend on the assigned
 * certification plan remain marked TODO(SHIFT4-ANALYST).
 *
 * Rules kept here:
 * - An HTTP 200 alone is never success: the answer must carry the invoice we
 *   sent and an approval response code.
 * - Payments are never retried. A timeout, lost connection, HTTP 5xx or an
 *   unreadable answer means "unknown": Shift4 is asked about the invoice, and
 *   if that doesn't settle it the payment waits for reconciliation.
 */
import { request as httpsRequest } from "node:https";
import { randomInt, randomUUID } from "node:crypto";
import {
  API_URL, COMPANY_NAME, INTERFACE_NAME, INTERFACE_VERSION, assertAllowedUrl, sanitize, Shift4Blocked, tlsAdvice, type Shift4Environment,
} from "./config.js";

export type HttpReply = { status: number; body: string; headers?: Record<string, string> };
export type TransportRequest = { method: "GET" | "POST" | "DELETE"; url: string; headers: Record<string, string>; body?: string; timeoutMs: number };
export type Transport = (r: TransportRequest) => Promise<HttpReply>;

export class TransportError extends Error {
  constructor(public kind: "timeout" | "network" | "tls", message: string, public code?: string) { super(message); }
}

/** Real HTTPS (certificate checks always on; Node's trusted roots plus NODE_EXTRA_CA_CERTS). */
export const httpsTransport: Transport = (r) => new Promise((resolve, reject) => {
  const req = httpsRequest(r.url, { method: r.method, headers: { ...r.headers, ...(r.body ? { "content-length": Buffer.byteLength(r.body) } : {}) }, timeout: r.timeoutMs }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), String(Array.isArray(v) ? v[0] : v ?? "")])) }));
  });
  req.on("timeout", () => req.destroy(new TransportError("timeout", `No answer from Shift4 within ${Math.round(r.timeoutMs / 1000)} s`)));
  req.on("error", (e: any) => {
    if (e instanceof TransportError) return reject(e);
    const tls = tlsAdvice(e?.code);
    reject(tls ? new TransportError("tls", tls, e?.code) : new TransportError("network", `Couldn't reach Shift4 (${e?.code ?? "connection error"})`, e?.code));
  });
  if (r.body) req.write(r.body);
  req.end();
});

/** OpenAPI-required local merchant date/time: ISO 8601 including timezone offset. */
export function shift4DateTime(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19)}${off >= 0 ? "+" : "-"}${pad(off / 60)}:${pad(off % 60)}`;
}
/** TODO(SHIFT4-DOCS): confirm invoice length/uniqueness rules (10 digits assumed). */
export const newInvoice = () => String(randomInt(1, 10_000_000_000)).padStart(10, "0");

export type Operation = "access_token" | "authorization" | "incremental" | "capture" | "sale" | "refund" | "void" | "lookup";
export type Outcome = {
  status: "approved" | "partial" | "declined" | "error" | "unknown";
  invoice: string | null;
  approvedCents: number | null;
  authCode: string | null;
  responseCode: string;
  responseText: string;
  httpStatus: number | null;
  token: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  /** What went wrong, for the Errors list. */
  errorKind: string | null;
  needsReconciliation: boolean;
};
export type Activity = {
  operation: Operation; category: "credentials" | "transaction" | "invoice"; method: string; path: string; invoice: string | null; amountCents: number | null;
  httpStatus: number | null; result: string; durationMs: number; requestSanitized: unknown; responseSanitized: unknown; correlationId: string; retryCount: number;
};
export type PaymentInput = {
  amountCents: number;
  /** GTV token for card on file. */
  token?: string | null;
  /** Commerce Engine terminal for card present. */
  terminalId?: string | null;
  /** The earlier transaction's invoice (capture, void, incremental). */
  parentInvoice?: string | null;
};

const BRAND: Record<string, string> = { VS: "VISA", MC: "MC", AX: "AMEX", NS: "DISC" }; // TODO(SHIFT4-DOCS): card type codes
const APPROVED = new Set(["A"]); // TODO(SHIFT4-DOCS): confirm response codes
const PARTIAL = new Set(["P"]);
const DECLINED = new Set(["D", "C", "R"]);

function parse(body: string) {
  try { const json = JSON.parse(body); return { json, first: Array.isArray(json?.result) ? json.result[0] : null, ok: true }; }
  catch { return { json: null, first: null, ok: false }; }
}
const errText = (e: any) => [e?.shortText, e?.longText].filter(Boolean).join(": ") || null;
const blank = (invoice: string | null): Omit<Outcome, "status" | "responseCode" | "responseText" | "errorKind"> =>
  ({ invoice, approvedCents: null, authCode: null, httpStatus: null, token: null, cardBrand: null, cardLast4: null, needsReconciliation: false });

/** Shift4 PMS certification interface (Client GUID / Auth Token / Access Token). Not the Developer Sandbox. */
export class Shift4PmsCertificationClient {
  readonly correlationId: string;
  constructor(
    private o: { environment: Shift4Environment; accessToken: string | null; timeoutMs: number; transport: Transport; onActivity?: (a: Activity) => Promise<void> | void; correlationId?: string },
  ) { this.correlationId = o.correlationId ?? randomUUID(); }

  private url(path: string) { return `${API_URL[this.o.environment]}${path}`; }
  private headers(withToken: boolean) {
    return {
      "content-type": "application/json", accept: "application/json",
      InterfaceVersion: INTERFACE_VERSION, InterfaceName: INTERFACE_NAME, CompanyName: COMPANY_NAME,
      ...(withToken && this.o.accessToken ? { AccessToken: this.o.accessToken } : {}),
    };
  }

  /** One HTTP call, logged (sanitized) whatever happens. */
  private async send(op: Operation, category: Activity["category"], method: TransportRequest["method"], path: string, body: object | null, extra: Record<string, string>, meta: { invoice: string | null; amountCents: number | null }, withToken = true) {
    const url = this.url(path);
    assertAllowedUrl(this.o.environment, url);
    const req: TransportRequest = { method, url, headers: { ...this.headers(withToken), ...extra }, timeoutMs: this.o.timeoutMs, ...(body ? { body: JSON.stringify(body) } : {}) };
    const started = Date.now();
    let reply: HttpReply | null = null;
    let failure: unknown = null;
    try { reply = await this.o.transport(req); } catch (e) { failure = e; }
    const parsed = reply ? parse(reply.body) : null;
    await this.o.onActivity?.({
      operation: op, category, method, path, invoice: meta.invoice, amountCents: meta.amountCents, httpStatus: reply?.status ?? null, durationMs: Date.now() - started,
      result: failure ? (failure instanceof TransportError ? failure.kind : "error") : `HTTP ${reply!.status}`, correlationId: this.correlationId, retryCount: 0,
      requestSanitized: sanitize({ method, path, headers: req.headers, body: body ?? undefined }),
      responseSanitized: failure ? { error: (failure as Error).message } : sanitize(parsed?.ok ? parsed.json : { unreadable: reply!.body.slice(0, 300) }),
    });
    if (failure) throw failure;
    return { reply: reply!, parsed: parsed! };
  }

  /** Documented POST /credentials/accesstoken. The Auth Token only passes through and is sanitized from logs. */
  async exchangeAccessToken(authToken: string, guid: string): Promise<{ ok: true; accessToken: string } | { ok: false; message: string; httpStatus: number | null }> {
    try {
      const { reply, parsed } = await this.send("access_token", "credentials", "POST", "/credentials/accesstoken", { dateTime: shift4DateTime(), credential: { authToken, clientGuid: guid } }, {}, { invoice: null, amountCents: null }, false);
      const token = parsed.first?.credential?.accessToken;
      if (reply.status < 300 && typeof token === "string" && token.length > 0) return { ok: true, accessToken: token };
      return { ok: false, httpStatus: reply.status, message: `Shift4 refused the Auth Token${errText(parsed.first?.error) ? ` (${errText(parsed.first?.error)})` : ` (HTTP ${reply.status})`}` };
    } catch (e: any) {
      return { ok: false, httpStatus: null, message: e instanceof Shift4Blocked ? e.message : e?.message ?? String(e) };
    }
  }

  /** Reads Shift4's answer for a payment. Never "approved" on HTTP status alone. */
  private outcome(op: Operation, reply: HttpReply, parsed: ReturnType<typeof parse>, invoice: string | null): Outcome {
    const b = blank(invoice);
    const error = parsed.first?.error ?? parsed.json?.error;
    if (reply.status === 401 || reply.status === 403) {
      return { ...b, httpStatus: reply.status, status: "error", responseCode: `HTTP${reply.status}`, errorKind: "token_revoked", responseText: `Shift4 refused OnePMS's Access Token${errText(error) ? ` (${errText(error)})` : ""}. The merchant must be reauthorized with a new Auth Token.` };
    }
    if (reply.status >= 500) return { ...b, httpStatus: reply.status, status: "unknown", needsReconciliation: true, responseCode: `HTTP${reply.status}`, errorKind: "http_5xx", responseText: `Shift4 answered HTTP ${reply.status}; the result isn't known` };
    if (!parsed.ok) return { ...b, httpStatus: reply.status, status: "unknown", needsReconciliation: true, responseCode: "UNREADABLE", errorKind: "unknown_result", responseText: "Shift4's answer couldn't be read; the result isn't known" };
    if (error) {
      const text = errText(error) ?? `HTTP ${reply.status}`;
      const device = /device|terminal|offline/i.test(text); // TODO(SHIFT4-DOCS): Commerce Engine device error codes
      return { ...b, httpStatus: reply.status, status: "error", responseCode: String(error.primaryCode ?? `HTTP${reply.status}`), errorKind: device ? "device_unavailable" : reply.status >= 400 ? "http_4xx" : "invalid_request", responseText: text };
    }
    const t = parsed.first?.transaction;
    if (!t) return { ...b, httpStatus: reply.status, status: "unknown", needsReconciliation: true, responseCode: "NO_RESULT", errorKind: "unknown_result", responseText: "Shift4's answer had no transaction result" };
    if (invoice && String(t.invoice ?? "") !== invoice) {
      return { ...b, httpStatus: reply.status, status: "unknown", needsReconciliation: true, responseCode: "INVOICE_MISMATCH", errorKind: "unknown_result", responseText: `Shift4 answered for invoice ${t.invoice ?? "?"}, not ${invoice}` };
    }
    const code = String(t.responseCode ?? "");
    const card = parsed.first?.card ?? {};
    const masked = String(card.number ?? "");
    const common = {
      ...b, httpStatus: reply.status, responseCode: code || "NONE", authCode: t.authorizationCode ?? null, token: card.token?.value ?? null,
      cardBrand: card.type ? BRAND[String(card.type)] ?? String(card.type) : null, cardLast4: /\d{4}$/.test(masked) ? masked.slice(-4) : null,
      approvedCents: parsed.first?.amount?.total != null ? Math.round(Number(parsed.first.amount.total) * 100) : null,
    };
    if (APPROVED.has(code)) return { ...common, status: "approved", errorKind: null, responseText: "Approved" };
    if (PARTIAL.has(code)) return { ...common, status: "partial", errorKind: "partial_approval", responseText: `Partially approved${common.approvedCents != null ? ` (${(common.approvedCents / 100).toFixed(2)})` : ""}` };
    if (DECLINED.has(code)) return { ...common, status: "declined", errorKind: "declined", responseText: errText(t) ?? (code === "R" ? "Referral: call for authorization" : "Declined") };
    return { ...common, status: "error", errorKind: "invalid_request", responseText: errText(t) ?? `Not approved (response code ${code || "none"})` };
  }

  /** A payment call: on any doubt, ask Shift4 about the invoice before deciding. */
  private async pay(op: Operation, method: TransportRequest["method"], path: string, body: object | null, extra: Record<string, string>, invoice: string | null, amountCents: number | null): Promise<Outcome> {
    let out: Outcome;
    try {
      const { reply, parsed } = await this.send(op, method === "GET" ? "invoice" : "transaction", method, path, body, extra, { invoice, amountCents });
      out = this.outcome(op, reply, parsed, invoice);
    } catch (e: any) {
      if (e instanceof Shift4Blocked) return { ...blank(invoice), status: "error", responseCode: "BLOCKED", responseText: e.message, errorKind: "invalid_request" };
      out = { ...blank(invoice), status: "unknown", needsReconciliation: true, responseCode: e instanceof TransportError ? e.kind.toUpperCase() : "ERROR",
        errorKind: e instanceof TransportError ? (e.kind === "tls" ? "tls" : e.kind === "timeout" ? "timeout" : "communication") : "communication", responseText: e?.message ?? String(e) };
    }
    if (out.status !== "unknown" || !invoice) return out;
    // TODO(SHIFT4-DOCS): follow "Timeouts And Communication Failures" exactly (Shift4 may require a void when still unknown).
    const found = await this.lookup(invoice).catch(() => null);
    if (found && (found.status === "approved" || found.status === "declined" || found.status === "partial")) return { ...found, errorKind: found.errorKind ?? null, needsReconciliation: false, responseText: `${found.responseText} (confirmed by invoice lookup after: ${out.responseText})` };
    return out;
  }

  /**
   * TODO(SHIFT4-DOCS): request body for Commerce Engine For Cloud ("device") and GTV token ("card.token")
   * — field names, clerk and lodging (hotel) fields come from the API Reference / test script.
   */
  private body(p: PaymentInput, invoice: string) {
    return {
      dateTime: shift4DateTime(),
      amount: { total: Number((p.amountCents / 100).toFixed(2)) },
      transaction: { invoice },
      ...(p.token ? { card: { token: { value: p.token } } } : p.terminalId ? { device: { terminalId: p.terminalId } } : {}),
    };
  }

  authorize(p: PaymentInput) { const inv = newInvoice(); return this.pay("authorization", "POST", "/transactions/authorization", this.body(p, inv), {}, inv, p.amountCents); }
  sale(p: PaymentInput) { const inv = newInvoice(); return this.pay("sale", "POST", "/transactions/sale", this.body(p, inv), {}, inv, p.amountCents); }
  refund(p: PaymentInput) { const inv = newInvoice(); return this.pay("refund", "POST", "/transactions/refund", this.body(p, inv), {}, inv, p.amountCents); }
  /** Documented POST /transactions/capture; lodging fields must match the Analyst-approved integration plan. */
  capture(p: PaymentInput) {
    const inv = p.parentInvoice ?? null;
    return this.pay("capture", "POST", "/transactions/capture", { dateTime: shift4DateTime(), amount: { total: Number((p.amountCents / 100).toFixed(2)) }, transaction: { invoice: inv }, ...(p.token ? { card: { token: { value: p.token } } } : {}) }, {}, inv, p.amountCents);
  }
  /**
   * Incremental authorization on the same invoice (e.g. the stay is extended).
   * The OpenAPI documents repeat authorization on the same invoice for an
   * amount change. Exact hotel-extension fields remain TODO(SHIFT4-ANALYST).
   */
  incremental(p: PaymentInput) {
    const inv = p.parentInvoice ?? null;
    return this.pay("incremental", "POST", "/transactions/authorization", { dateTime: shift4DateTime(), amount: { total: Number((p.amountCents / 100).toFixed(2)) }, transaction: { invoice: inv }, ...(p.token ? { card: { token: { value: p.token } } } : {}) }, {}, inv, p.amountCents);
  }
  /** Documented DELETE /transactions/invoice with the Invoice header. */
  void(p: PaymentInput) { const inv = p.parentInvoice ?? null; return this.pay("void", "DELETE", "/transactions/invoice", null, inv ? { Invoice: inv } : {}, inv, p.amountCents); }
  /** Documented GET /transactions/invoice with the Invoice header. */
  async lookup(invoice: string): Promise<Outcome> {
    try {
      const { reply, parsed } = await this.send("lookup", "invoice", "GET", "/transactions/invoice", null, { Invoice: invoice }, { invoice, amountCents: null });
      return this.outcome("lookup", reply, parsed, invoice);
    } catch (e: any) {
      return { ...blank(invoice), status: "unknown", needsReconciliation: true, responseCode: "LOOKUP_FAILED", errorKind: "communication", responseText: e?.message ?? String(e) };
    }
  }
}

/** Older name, kept for existing imports. */
export { Shift4PmsCertificationClient as Shift4Client };
