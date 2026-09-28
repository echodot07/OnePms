/**
 * Fake Shift4 for MOCK mode and automated tests. It runs inside OnePMS as a
 * transport function: it has no network code, so it can never reach a real
 * Shift4 host (and config.assertAllowedUrl only lets MOCK use mock:// URLs).
 *
 * It answers in the same shape the real client reads (see client.ts TODOs),
 * so MOCK exercises the real OnePMS code path.
 *
 * Card behaviour (the card the clerk says was presented to the fake terminal):
 *   last 4 "0002" → declined, "0119" → no answer (never processed).
 * Test Center behaviours (queued with mockNext): decline, partial, timeout
 * (not processed), lost_response (processed, answer lost), http500,
 * malformed (processed, unreadable answer), device_offline, revoke_token.
 */
import { randomBytes } from "node:crypto";
import { MOCK_CLIENT_GUID } from "./config.js";
import { TransportError, type HttpReply, type Transport } from "./client.js";

export type MockBehavior = "decline" | "partial" | "timeout" | "lost_response" | "http500" | "malformed" | "device_offline" | "revoke_token";
type Stored = { op: string; amountCents: number; authTotalCents: number; capturedCents: number; status: "approved" | "declined" | "partial"; voided: boolean; brand: string; last4: string; token: string; authCode: string; responseCode: string };

const invoices = new Map<string, Stored>();
const accessTokens = new Set<string>();
const revoked = new Set<string>();
const queue: MockBehavior[] = [];
const CODE: Record<string, string> = { VISA: "VS", MC: "MC", AMEX: "AX", DISC: "NS" };

/** The next fake-Shift4 payment call behaves like this (Test Center). */
export const mockNext = (b: MockBehavior) => { queue.push(b); };
export const mockReset = () => { queue.length = 0; lookupFailures = 0; };
export const mockInvoice = (invoice: string) => invoices.get(invoice) ?? null;
export const mockRevokeAll = () => { for (const t of accessTokens) revoked.add(t); };
let lookupFailures = 0;
/** The next n invoice lookups fail to connect (a lost answer that can't be confirmed straight away). */
export const mockLookupDown = (n: number) => { lookupFailures = n; };

const reply = (status: number, body: unknown): HttpReply => ({ status, body: JSON.stringify(body) });
const error = (status: number, shortText: string, primaryCode: string | number) => reply(status, { result: [{ error: { primaryCode, shortText, longText: `${shortText} (fake Shift4)` } }] });
const result = (invoice: string, s: Stored, amountCents: number) => reply(200, { result: [{
  dateTime: new Date().toISOString(), amount: { total: Number((amountCents / 100).toFixed(2)) },
  card: { type: CODE[s.brand] ?? s.brand, number: `XXXXXXXXXXXX${s.last4}`, token: { value: s.token } },
  transaction: { invoice, authorizationCode: s.authCode, responseCode: s.voided ? "A" : s.responseCode },
}] });

/**
 * A transport for one request. `card` is what the clerk says the guest
 * presented to the fake terminal (brand + last 4 only).
 */
export function mockShift4(card?: { brand?: string | null; last4?: string | null }): Transport {
  return async (r) => {
    if (!r.url.startsWith("mock://shift4/")) throw new Error("The fake Shift4 only answers mock:// requests");
    const path = r.url.replace(/^mock:\/\/shift4\/api\/rest\/v1/, "");
    let body: any = {};
    try { body = r.body ? JSON.parse(r.body) : {}; } catch { return error(400, "INVALID JSON", 400); }

    if (path === "/credentials/accesstoken" && r.method === "POST") {
      const c = body.credential ?? {};
      if (c.clientGuid !== MOCK_CLIENT_GUID || !c.authToken || /INVALID/i.test(String(c.authToken))) return error(400, "INVALID AUTH TOKEN", 9864);
      const token = `mock-at-${randomBytes(12).toString("hex")}`;
      accessTokens.add(token);
      return reply(200, { result: [{ dateTime: new Date().toISOString(), credential: { accessToken: token } }] });
    }

    const token = r.headers.AccessToken ?? "";
    if (!accessTokens.has(token) || revoked.has(token)) return error(401, "INVALID ACCESS TOKEN", 9864);
    const behavior = r.method === "GET" ? undefined : queue.shift();
    if (behavior === "revoke_token") { revoked.add(token); return error(401, "ACCESS TOKEN REVOKED", 9864); }

    if (path === "/transactions/invoice") {
      const inv = r.headers.Invoice ?? "";
      const s = invoices.get(inv);
      if (r.method === "GET" && lookupFailures > 0) { lookupFailures--; throw new TransportError("network", "The fake Shift4 couldn't be reached"); }
      if (r.method === "GET") return s ? result(inv, s, s.op === "authorization" ? s.authTotalCents : s.amountCents) : error(400, "INVOICE NOT FOUND", 9815);
      if (r.method === "DELETE") {
        if (!s) return error(400, "INVOICE NOT FOUND", 9815);
        if (behavior === "timeout") throw new TransportError("timeout", "No answer from the fake Shift4");
        s.voided = true;
        return result(inv, s, s.amountCents);
      }
    }

    const amountCents = Math.round(Number(body.amount?.total ?? 0) * 100);
    const inv = String(body.transaction?.invoice ?? "");
    if (!/^\d{10}$/.test(inv) || amountCents <= 0) return error(400, "INVALID REQUEST", 9020);
    const presentLast4 = card?.last4 ?? "1111";
    if (behavior === "device_offline" && !body.card?.token) return error(400, "DEVICE OFFLINE", "DEVICE");
    if (behavior === "timeout" || (presentLast4 === "0119" && !["capture"].includes(path.split("/").pop()!))) throw new TransportError("timeout", "No answer from the fake Shift4");
    if (behavior === "http500") return reply(500, { result: [{ error: { primaryCode: 500, shortText: "INTERNAL ERROR" } }] });

    const existing = invoices.get(inv);
    const decide = (): Pick<Stored, "status" | "responseCode"> =>
      behavior === "decline" || presentLast4 === "0002" ? { status: "declined", responseCode: "D" } : behavior === "partial" ? { status: "partial", responseCode: "P" } : { status: "approved", responseCode: "A" };
    let answerCents = amountCents;
    let s: Stored;

    if (path === "/transactions/capture") {
      if (!existing || existing.op !== "authorization" || existing.voided) return error(400, "INVOICE NOT FOUND", 9815);
      if (existing.capturedCents + amountCents > existing.authTotalCents) return error(400, "CAPTURE EXCEEDS AUTHORIZATION", 9956);
      existing.capturedCents += amountCents;
      s = existing;
      s.responseCode = "A";
    } else if (path === "/transactions/authorization" && existing) {
      // Incremental authorization on an existing authorization.
      if (existing.op !== "authorization" || existing.voided) return error(400, "INVOICE NOT FOUND", 9815);
      const d = decide();
      if (d.status === "declined") return result(inv, { ...existing, responseCode: "D" }, amountCents);
      existing.authTotalCents += amountCents;
      s = existing;
      s.responseCode = "A";
      answerCents = existing.authTotalCents;
    } else if (["/transactions/authorization", "/transactions/sale", "/transactions/refund"].includes(path)) {
      if (existing) return error(400, "DUPLICATE INVOICE", 9951);
      const d = decide();
      const brand = card?.brand ?? "VISA";
      s = {
        op: path.split("/").pop()!, amountCents, authTotalCents: amountCents, capturedCents: 0, ...d, voided: false, brand, last4: presentLast4,
        token: body.card?.token?.value ?? `mock-gtv-${randomBytes(8).toString("hex")}`, authCode: d.status === "declined" ? "" : randomBytes(3).toString("hex").toUpperCase(),
      };
      if (d.status === "partial") { s.amountCents = Math.floor(amountCents / 2); s.authTotalCents = s.amountCents; answerCents = s.amountCents; }
      if (d.status !== "declined") invoices.set(inv, s); else invoices.set(inv, s);
    } else {
      return error(404, "UNKNOWN ENDPOINT", 404);
    }
    if (behavior === "lost_response") throw new TransportError("timeout", "The fake Shift4 processed it, but the answer was lost");
    if (behavior === "malformed") return { status: 200, body: "<html>gateway hiccup</html>" };
    return result(inv, s, answerCents);
  };
}
