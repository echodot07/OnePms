/**
 * Shift4 Developer Sandbox: keys, test payments, refunds, reconciliation and
 * webhooks, with every call logged (sanitized) and every object saved.
 * Test mode only. Separate from the PMS certification interface.
 *
 * Keys: per hotel, typed by that hotel's Owner, stored encrypted (no
 * server-wide keys: each hotel uses its own Shift4 account). Live
 * keys are refused. No endpoint ever returns a key.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../../../mfa.js";
import { mask } from "../config.js";
import { httpsTransport, type Transport } from "../client.js";
import { chargeSucceeded, Shift4DeveloperSandboxClient, type SandboxActivity, type SandboxReply } from "./client.js";
import {
  hashToken, isLiveKey, PUBLIC_KEY_RE, sandboxModeOk, sanitize, SECRET_KEY_RE, TEST_CARDS, testCardExtras, type TestCardKey,
} from "./config.js";
import { FAKE_SECRET_KEY, fakeSandbox } from "./fake.js";

export class SandboxError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type Txn = typeof s.shift4SandboxTransactions.$inferSelect;
/** fake = the offline fake sandbox (mock:// URL, fake key). Otherwise Shift4's sandbox at api.shift4.com. */
export type SbxCtx = { db: Db; secrets: SecretBox; propertyId: string; userId: string | null; fake: boolean; transport?: Transport; correlationId?: string; system?: string };

// ================================================================ Keys + settings

export async function sandboxSettings(db: Db, propertyId: string) {
  const [row] = await db.select().from(s.shift4SandboxSettings).where(eq(s.shift4SandboxSettings.propertyId, propertyId));
  if (row) return row;
  await db.insert(s.shift4SandboxSettings).values({ propertyId }).onConflictDoNothing();
  const [again] = await db.select().from(s.shift4SandboxSettings).where(eq(s.shift4SandboxSettings.propertyId, propertyId));
  return again!;
}

/** Where each key comes from, whether it's usable, and why not. Never the key itself (except to the server-side client). */
export async function sandboxKeys(db: Db, secrets: SecretBox, propertyId: string) {
  const row = await sandboxSettings(db, propertyId);
  const open = (v: string | null) => { if (!v) return ""; try { return secrets.open(v); } catch { return ""; } };
  // Each hotel has its own sandbox keys (typed by its Owner, stored encrypted). No server-wide keys.
  const secret = open(row.secretKeyEnc);
  const pub = open(row.publicKeyEnc);
  const problems: string[] = [];
  if (!sandboxModeOk()) problems.push("SHIFT4_DEV_MODE must be \"test\": the Developer Sandbox only runs in test mode");
  if (secret && isLiveKey(secret)) problems.push("The secret key is a LIVE key. Only sk_test_ keys are allowed here");
  else if (secret && !SECRET_KEY_RE.test(secret)) problems.push("The secret key doesn't look like a Shift4 test secret key (sk_test_…)");
  if (pub && isLiveKey(pub)) problems.push("The public key is a LIVE key. Only pk_test_ keys are allowed here");
  const secretOk = !!secret && SECRET_KEY_RE.test(secret) && !isLiveKey(secret) && sandboxModeOk();
  return {
    secretKey: secretOk ? secret : null,
    secret: { configured: !!secret, usable: secretOk, source: row.secretKeyEnc ? "saved" : null, hint: secret ? mask(secret) : null },
    public: { configured: !!pub, valid: !!pub && PUBLIC_KEY_RE.test(pub), source: row.publicKeyEnc ? "saved" : null, hint: pub ? mask(pub) : null },
    webhook: { configured: !!row.webhookTokenHash, hint: row.webhookTokenHint, createdAt: row.webhookTokenAt },
    problems, row,
  };
}

/** Owner typed keys: validated, encrypted, only a masked hint kept readable. */
export async function saveKeys(db: Db, secrets: SecretBox, propertyId: string, userId: string, k: { secretKey?: string | null; publicKey?: string | null }) {
  const set: Partial<typeof s.shift4SandboxSettings.$inferInsert> = { updatedBy: userId, updatedAt: new Date() };
  if (k.secretKey !== undefined) {
    if (k.secretKey !== null) {
      if (isLiveKey(k.secretKey)) throw new SandboxError(400, "That's a LIVE secret key. The Developer Sandbox only takes test keys (sk_test_…).");
      if (!SECRET_KEY_RE.test(k.secretKey)) throw new SandboxError(400, "That doesn't look like a Shift4 test secret key (it starts with sk_test_).");
    }
    set.secretKeyEnc = k.secretKey ? secrets.seal(k.secretKey) : null;
    set.secretKeyHint = k.secretKey ? mask(k.secretKey) : null;
  }
  if (k.publicKey !== undefined) {
    if (k.publicKey !== null) {
      if (isLiveKey(k.publicKey)) throw new SandboxError(400, "That's a LIVE public key. Only test keys (pk_test_…) are allowed.");
      if (!PUBLIC_KEY_RE.test(k.publicKey)) throw new SandboxError(400, "That doesn't look like a Shift4 test public key (it starts with pk_test_).");
    }
    set.publicKeyEnc = k.publicKey ? secrets.seal(k.publicKey) : null;
    set.publicKeyHint = k.publicKey ? mask(k.publicKey) : null;
  }
  await sandboxSettings(db, propertyId);
  await db.update(s.shift4SandboxSettings).set(set).where(eq(s.shift4SandboxSettings.propertyId, propertyId));
}

// ================================================================ Client + logging

/** No call leaves OnePMS without a usable test secret key (missing, live or malformed keys are refused). */
export function assertKeyUsable(key: string | null, problem?: string) {
  if (!key) throw new SandboxError(409, problem ?? "Shift4 sandbox secret key missing. Save your TEST secret key on the Sandbox tab.");
  if (isLiveKey(key)) throw new SandboxError(409, "A LIVE key can't be used by the Developer Sandbox");
  if (!SECRET_KEY_RE.test(key) || !sandboxModeOk()) throw new SandboxError(409, "Not a usable Shift4 test secret key");
  return key;
}

export async function clientFor(c: SbxCtx, extra: { reservationId?: string | null; folioId?: string | null; webhookEventId?: string | null; keyOverride?: string } = {}) {
  let key = FAKE_SECRET_KEY;
  if (extra.keyOverride) key = extra.keyOverride; // Test Center only: a deliberately wrong test key
  else if (!c.fake) {
    const k = await sandboxKeys(c.db, c.secrets, c.propertyId);
    key = assertKeyUsable(k.secretKey, k.problems[0]);
  }
  const onActivity = async (a: SandboxActivity) => {
    await c.db.insert(s.shift4ActivityLogs).values({
      propertyId: c.propertyId, actorUserId: c.userId, actorSystem: c.userId ? null : c.system ?? "OnePMS", operation: a.operation, environment: c.fake ? "sandbox_fake" : "sandbox",
      endpointCategory: "sandbox", method: a.method, path: a.path, reservationId: extra.reservationId ?? null, folioId: extra.folioId ?? null, amountCents: a.amountCents,
      httpStatus: a.httpStatus, result: a.result, durationMs: a.durationMs, correlationId: a.correlationId, webhookEventId: extra.webhookEventId ?? null,
      requestSanitized: a.requestSanitized, responseSanitized: { shift4RequestId: a.shift4RequestId, idempotentReplayed: a.idempotentReplayed, body: a.responseSanitized }, isTest: c.fake,
    });
    const set = a.httpStatus != null && a.httpStatus < 500 && a.httpStatus !== 401 && a.httpStatus !== 403
      ? { lastSuccessAt: new Date() } : { lastError: `${a.operation}: ${a.result}`, lastErrorAt: new Date() };
    if (!c.fake) await c.db.update(s.shift4SandboxSettings).set(set).where(eq(s.shift4SandboxSettings.propertyId, c.propertyId));
  };
  return new Shift4DeveloperSandboxClient({ secretKey: key, fake: c.fake, transport: c.fake ? fakeSandbox() : c.transport ?? httpsTransport, onActivity, ...(c.correlationId ? { correlationId: c.correlationId } : {}) });
}

async function recordError(c: SbxCtx, kind: string, message: string, operation: string, txnId: string | null, correlationId: string, retryable = false) {
  await c.db.insert(s.shift4Errors).values({ propertyId: c.propertyId, environment: "sandbox", sandboxTransactionId: txnId, kind, message: message.slice(0, 500), operation, correlationId, retryable, isTest: c.fake });
}

// ================================================================ Connection test

export async function testConnection(c: SbxCtx) {
  const started = Date.now();
  const client = await clientFor(c);
  const r = await client.listCharges();
  const checks = [
    { name: "API reachable (DNS + connection)", ok: r.httpStatus != null, detail: r.httpStatus == null ? r.message : `HTTP ${r.httpStatus}` },
    { name: "TLS certificate valid", ok: r.httpStatus != null || r.errorKind !== "tls", detail: r.errorKind === "tls" ? r.message : undefined },
    { name: "Authentication accepted", ok: r.kind === "ok", detail: r.kind === "ok" ? undefined : r.message },
    { name: "Test account recognized", ok: r.kind === "ok" && Array.isArray(r.json?.list), detail: c.fake ? "Fake sandbox" : "Test secret key (sk_test_) and a charge list answer" },
  ];
  const ok = checks.every((x) => x.ok);
  if (!ok) await recordError(c, r.errorKind ?? "auth_failure", r.message, "test_connection", null, client.correlationId);
  return { ok, checks, correlationId: client.correlationId, durationMs: Date.now() - started, message: ok ? "Connected to the Shift4 sandbox (test mode)" : r.message };
}

// ================================================================ Payments

type Links = { reservationId?: string | null; folioId?: string | null; guestId?: string | null };
const cardInfo = (j: any) => ({ cardBrand: j?.card?.brand ?? j?.brand ?? null, cardLast4: j?.card?.last4 ?? j?.last4 ?? null });

async function claim(c: SbxCtx, requestKey: string, values: Omit<typeof s.shift4SandboxTransactions.$inferInsert, "propertyId" | "requestKey" | "correlationId">, correlationId: string) {
  const [row] = await c.db.insert(s.shift4SandboxTransactions).values({ ...values, propertyId: c.propertyId, requestKey, correlationId, fake: c.fake, createdBy: c.userId })
    .onConflictDoNothing().returning();
  return row ?? null;
}
async function byKey(c: SbxCtx, requestKey: string) {
  const [row] = await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.propertyId, c.propertyId), eq(s.shift4SandboxTransactions.requestKey, requestKey)));
  return row!;
}
async function duplicate(c: SbxCtx, requestKey: string, operation: string) {
  const row = await byKey(c, requestKey);
  await recordError(c, "duplicate_prevented", `The same ${operation} request was sent again; Shift4 was not called a second time`, operation, row.id, row.correlationId);
  await c.db.insert(s.shift4ActivityLogs).values({ propertyId: c.propertyId, actorUserId: c.userId, operation: `${operation}_duplicate_blocked`, environment: c.fake ? "sandbox_fake" : "sandbox", endpointCategory: "sandbox", result: "blocked (duplicate)", correlationId: row.correlationId, isTest: c.fake, amountCents: row.amountCents });
  return { txn: row, duplicate: true as const };
}

/** Apply a charge answer (or a failure) to a row. */
async function applyCharge(c: SbxCtx, row: Txn, r: SandboxReply, expect: { amountCents: number; currency: string; captured: boolean }, correlationId: string) {
  const good = chargeSucceeded(r, expect.amountCents, expect.currency, expect.captured);
  let set: Partial<Txn>;
  if (good.ok) set = { status: "succeeded", shift4Id: r.json.id, captured: !!r.json.captured, ...cardInfo(r.json), httpStatus: r.httpStatus, needsReconciliation: false, failureCode: null, failureMessage: null };
  else if (r.kind === "declined") set = { status: "failed", shift4Id: r.error?.chargeId ?? null, failureCode: r.error?.code ?? "card_error", failureMessage: r.error?.message ?? r.message, httpStatus: r.httpStatus, needsReconciliation: false };
  else if (r.kind === "unknown") set = { status: "unknown", needsReconciliation: true, failureMessage: r.message, httpStatus: r.httpStatus };
  else if (r.kind === "ok") set = { status: "unknown", needsReconciliation: true, failureMessage: `Answer didn't prove success: ${good.why}`, httpStatus: r.httpStatus, shift4Id: r.json?.id ?? null };
  else set = { status: "failed", failureCode: r.error?.code ?? r.errorKind, failureMessage: r.message, httpStatus: r.httpStatus };
  const [updated] = await c.db.update(s.shift4SandboxTransactions).set({ ...set, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, row.id)).returning();
  if (set.status !== "succeeded") {
    const kind = r.kind === "declined" ? "declined" : r.kind === "unknown" ? (r.errorKind ?? "unknown_result") : r.kind === "ok" ? "unknown_result" : (r.errorKind ?? "invalid_request");
    await recordError(c, kind, set.failureMessage ?? r.message, row.operation, row.id, correlationId, set.status === "unknown");
  }
  return updated!;
}

/**
 * Authorization (captured:false) or sale (captured:true) with a Shift4 test card:
 * token first (tokenization), then the charge by token. One row per request key;
 * a repeated key never reaches Shift4 again.
 */
export async function createPayment(c: SbxCtx, p: { operation: "authorization" | "sale"; amountCents: number; currency?: string; card: TestCardKey; requestKey: string; description?: string } & Links) {
  const currency = p.currency ?? "USD";
  const correlationId = c.correlationId ?? randomUUID();
  const links = { reservationId: p.reservationId ?? null, folioId: p.folioId ?? null, guestId: p.guestId ?? null };
  const row = await claim(c, p.requestKey, { kind: "charge", operation: p.operation, amountCents: p.amountCents, currency, status: "pending", ...links }, correlationId);
  if (!row) return duplicate(c, p.requestKey, p.operation);
  const client = await clientFor({ ...c, correlationId }, links);
  const card = TEST_CARDS[p.card];

  // 1) Token (a test card number goes to Shift4 once and is never stored or logged).
  const tokKey = `${p.requestKey}:token`;
  const tokRow = await claim(c, tokKey, { kind: "token", operation: "token", status: "pending", ...links }, correlationId);
  const tr = await client.createToken({ number: card.number, ...testCardExtras() }, tokKey);
  const tokenId: string | null = tr.kind === "ok" && typeof tr.json?.id === "string" ? tr.json.id : null;
  if (tokRow) await c.db.update(s.shift4SandboxTransactions).set({ status: tokenId ? "created" : tr.kind === "unknown" ? "unknown" : "failed", shift4Id: tokenId, reference: tokenId ? mask(tokenId) : null, ...cardInfo(tr.json), httpStatus: tr.httpStatus, failureMessage: tokenId ? null : tr.message, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, tokRow.id));
  if (!tokenId) {
    const [u] = await c.db.update(s.shift4SandboxTransactions).set({ status: "failed", failureCode: "token_failed", failureMessage: `Tokenization failed: ${tr.message}`, httpStatus: tr.httpStatus, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, row.id)).returning();
    await recordError(c, tr.errorKind ?? "invalid_request", `Tokenization failed: ${tr.message}`, "token", row.id, correlationId);
    return { txn: u!, duplicate: false as const };
  }

  // 2) Charge by token. The request is kept (encrypted) so an UNKNOWN result can be checked under the same Idempotency-Key.
  const body = { amountCents: p.amountCents, currency, card: tokenId, captured: p.operation === "sale", description: p.description ?? `OnePMS sandbox ${p.operation}` };
  await c.db.update(s.shift4SandboxTransactions).set({ requestEnc: c.secrets.seal(JSON.stringify(body)), reference: mask(tokenId) }).where(eq(s.shift4SandboxTransactions.id, row.id));
  const r = await client.createCharge(body, `${p.requestKey}:charge`);
  const txn = await applyCharge(c, row, r, { amountCents: p.amountCents, currency, captured: p.operation === "sale" }, correlationId);
  return { txn, duplicate: false as const };
}

async function parentCharge(c: SbxCtx, id: string) {
  const [t] = await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.id, id), eq(s.shift4SandboxTransactions.propertyId, c.propertyId)));
  if (!t || t.kind !== "charge" || !["authorization", "sale"].includes(t.operation)) throw new SandboxError(404, "Sandbox charge not found");
  if (t.fake !== c.fake) throw new SandboxError(409, t.fake ? "That charge was made in the fake sandbox" : "That charge was made in the Shift4 sandbox");
  return t;
}

/** Capture an authorization (full amount; TODO(SHIFT4-DOCS): a smaller capture isn't documented). */
export async function captureCharge(c: SbxCtx, id: string, requestKey: string) {
  const parent = await parentCharge(c, id);
  if (parent.status !== "succeeded" || !parent.shift4Id) throw new SandboxError(409, "Only a successful authorization can be captured");
  if (parent.captured) throw new SandboxError(409, "Already captured");
  const correlationId = c.correlationId ?? randomUUID();
  const row = await claim(c, requestKey, { kind: "charge", operation: "capture", parentId: parent.id, shift4Id: parent.shift4Id, amountCents: parent.amountCents, currency: parent.currency, status: "pending", reservationId: parent.reservationId, folioId: parent.folioId, guestId: parent.guestId }, correlationId);
  if (!row) return duplicate(c, requestKey, "capture");
  const client = await clientFor({ ...c, correlationId }, parent);
  const r = await client.captureCharge(parent.shift4Id, requestKey, parent.amountCents);
  const txn = await applyCharge(c, row, r, { amountCents: parent.amountCents!, currency: parent.currency, captured: true }, correlationId);
  if (txn.status === "succeeded") await c.db.update(s.shift4SandboxTransactions).set({ captured: true, capturedCents: parent.amountCents, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, parent.id));
  return { txn, duplicate: false as const };
}

/** Refund (part of) a successful charge. The original row is never changed except its refunded total. */
export async function refundCharge(c: SbxCtx, id: string, amountCents: number, requestKey: string) {
  const parent = await parentCharge(c, id);
  if (parent.status !== "succeeded" || !parent.shift4Id) throw new SandboxError(409, "Only a successful charge can be refunded");
  const left = (parent.amountCents ?? 0) - (parent.refundedCents ?? 0);
  if (amountCents <= 0 || amountCents > left) throw new SandboxError(400, `Refund must be between $0.01 and $${(left / 100).toFixed(2)}`);
  const correlationId = c.correlationId ?? randomUUID();
  const row = await claim(c, requestKey, { kind: "refund", operation: "refund", parentId: parent.id, amountCents, currency: parent.currency, status: "pending", reservationId: parent.reservationId, folioId: parent.folioId, guestId: parent.guestId, cardBrand: parent.cardBrand, cardLast4: parent.cardLast4 }, correlationId);
  if (!row) return duplicate(c, requestKey, "refund");
  const client = await clientFor({ ...c, correlationId }, parent);
  const r = await client.createRefund(parent.shift4Id, amountCents, requestKey);
  const ok = r.kind === "ok" && r.json?.objectType === "refund" && r.json?.status === "successful" && Number(r.json?.amount) === amountCents;
  const set: Partial<Txn> = ok ? { status: "succeeded", shift4Id: r.json.id, httpStatus: r.httpStatus }
    : r.kind === "unknown" ? { status: "unknown", needsReconciliation: true, failureMessage: r.message, httpStatus: r.httpStatus }
    : { status: "failed", failureCode: r.error?.code ?? r.errorKind, failureMessage: r.kind === "ok" ? "Answer didn't prove a successful refund" : r.message, httpStatus: r.httpStatus };
  const [txn] = await c.db.update(s.shift4SandboxTransactions).set({ ...set, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, row.id)).returning();
  if (ok) await c.db.update(s.shift4SandboxTransactions).set({ refundedCents: sql`coalesce(${s.shift4SandboxTransactions.refundedCents}, 0) + ${amountCents}`, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, parent.id));
  else await recordError(c, set.status === "unknown" ? (r.errorKind ?? "unknown_result") : "refund_failed", set.failureMessage ?? r.message, "refund", row.id, correlationId, set.status === "unknown");
  return { txn: txn!, duplicate: false as const };
}

/** A customer with the test card saved (card on file). */
export async function createCustomer(c: SbxCtx, p: { card: TestCardKey; email: string; requestKey: string } & Links) {
  const correlationId = c.correlationId ?? randomUUID();
  const links = { reservationId: p.reservationId ?? null, folioId: p.folioId ?? null, guestId: p.guestId ?? null };
  const row = await claim(c, p.requestKey, { kind: "customer", operation: "customer", status: "pending", ...links }, correlationId);
  if (!row) return duplicate(c, p.requestKey, "customer");
  const client = await clientFor({ ...c, correlationId }, links);
  const tr = await client.createToken({ number: TEST_CARDS[p.card].number, ...testCardExtras() }, `${p.requestKey}:token`);
  const tokenId = tr.kind === "ok" ? tr.json?.id : null;
  const r = tokenId ? await client.createCustomer(p.email, tokenId, `${p.requestKey}:customer`) : tr;
  const ok = r.kind === "ok" && typeof r.json?.id === "string";
  const [txn] = await c.db.update(s.shift4SandboxTransactions).set(ok
    ? { status: "created", shift4Id: r.json.id, reference: mask(r.json.id), ...cardInfo(r.json?.cards?.[0]), httpStatus: r.httpStatus, updatedAt: new Date() }
    : { status: r.kind === "unknown" ? "unknown" : "failed", failureMessage: r.message, httpStatus: r.httpStatus, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, row.id)).returning();
  if (!ok) await recordError(c, r.errorKind ?? "invalid_request", r.message, "customer", row.id, correlationId);
  return { txn: txn!, duplicate: false as const };
}

/**
 * Save a guest's card from a Shift4.js token made in the guest's browser
 * (the card number never reaches OnePMS): POST /customers { email, card: tokenId }.
 * Used by the booking engine to guarantee a web booking.
 */
export async function saveCardFromToken(c: SbxCtx, p: { tokenId: string; email: string; requestKey: string } & Links) {
  const correlationId = c.correlationId ?? randomUUID();
  const links = { reservationId: p.reservationId ?? null, folioId: p.folioId ?? null, guestId: p.guestId ?? null };
  const row = await claim(c, p.requestKey, { kind: "customer", operation: "customer", status: "pending", ...links }, correlationId);
  if (!row) return { ok: false as const, message: "This card was already sent", txn: null };
  const client = await clientFor({ ...c, correlationId }, links);
  const r = await client.createCustomer(p.email, p.tokenId, `${p.requestKey}:customer`);
  const ok = r.kind === "ok" && typeof r.json?.id === "string";
  const [txn] = await c.db.update(s.shift4SandboxTransactions).set(ok
    ? { status: "created", shift4Id: r.json.id, reference: mask(r.json.id), ...cardInfo(r.json?.cards?.[0]), httpStatus: r.httpStatus, updatedAt: new Date() }
    : { status: r.kind === "unknown" ? "unknown" : "failed", failureMessage: r.message, httpStatus: r.httpStatus, updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, row.id)).returning();
  if (!ok) await recordError(c, r.errorKind ?? "invalid_request", r.message, "customer", row.id, correlationId);
  return ok ? { ok: true as const, txn: txn! } : { ok: false as const, message: r.message, txn: txn! };
}

/** The hotel's Shift4 sandbox public key (pk_test_), for Shift4.js in the booking page. Public keys are meant to be public. */
export async function sandboxPublicKey(db: Db, secrets: SecretBox, propertyId: string) {
  const row = await sandboxSettings(db, propertyId);
  if (!row.publicKeyEnc || !sandboxModeOk()) return null;
  try { const k = secrets.open(row.publicKeyEnc); return PUBLIC_KEY_RE.test(k) && !isLiveKey(k) ? k : null; } catch { return null; }
}

/** Charge a saved customer (card on file) without the card. */
export async function chargeCustomer(c: SbxCtx, customerTxnId: string, p: { amountCents: number; requestKey: string }) {
  const [cust] = await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.id, customerTxnId), eq(s.shift4SandboxTransactions.propertyId, c.propertyId), eq(s.shift4SandboxTransactions.kind, "customer")));
  if (!cust?.shift4Id) throw new SandboxError(404, "Sandbox customer not found");
  const correlationId = c.correlationId ?? randomUUID();
  const row = await claim(c, p.requestKey, { kind: "charge", operation: "sale", amountCents: p.amountCents, currency: "USD", status: "pending", reference: cust.reference, reservationId: cust.reservationId, folioId: cust.folioId, guestId: cust.guestId }, correlationId);
  if (!row) return duplicate(c, p.requestKey, "sale");
  const client = await clientFor({ ...c, correlationId }, cust);
  const body = { amountCents: p.amountCents, currency: "USD", customerId: cust.shift4Id, captured: true, description: "OnePMS sandbox card-on-file charge" };
  await c.db.update(s.shift4SandboxTransactions).set({ requestEnc: c.secrets.seal(JSON.stringify(body)) }).where(eq(s.shift4SandboxTransactions.id, row.id));
  const r = await client.createCharge(body, `${p.requestKey}:charge`);
  return { txn: await applyCharge(c, row, r, { amountCents: p.amountCents, currency: "USD", captured: true }, correlationId), duplicate: false as const };
}

/**
 * Check a transaction with Shift4 (lost answer, lost webhook, or just to refresh):
 * - known charge id: GET /charges/{id} and copy its state;
 * - UNKNOWN before Shift4 gave an id: the original request is re-sent with the SAME
 *   Idempotency-Key. Shift4 documents that it answers a repeated key from its record
 *   (Idempotent-Replayed: true), so this can't charge twice. Only done when a person asks.
 */
export async function reconcile(c: SbxCtx, id: string) {
  const [t] = await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.id, id), eq(s.shift4SandboxTransactions.propertyId, c.propertyId)));
  if (!t) throw new SandboxError(404, "Sandbox transaction not found");
  if (t.fake !== c.fake) throw new SandboxError(409, "Wrong sandbox for this transaction");
  const correlationId = randomUUID();
  const client = await clientFor({ ...c, correlationId }, t);
  if (t.kind === "charge" && t.shift4Id) {
    const r = await client.retrieveCharge(t.shift4Id);
    if (r.kind !== "ok" || r.json?.objectType !== "charge") return { txn: t, changed: false, message: `Couldn't check: ${r.message}` };
    const ch = r.json;
    const status = ch.status === "successful" ? "succeeded" : ch.status === "failed" ? "failed" : "pending";
    const [u] = await c.db.update(s.shift4SandboxTransactions).set({
      status: t.operation === "capture" ? (ch.captured ? "succeeded" : t.status) : status, captured: !!ch.captured, refundedCents: t.operation === "capture" ? t.refundedCents : Number(ch.amountRefunded ?? t.refundedCents ?? 0),
      needsReconciliation: false, reconciledAt: t.needsReconciliation ? new Date() : t.reconciledAt, failureCode: ch.failureCode ?? null, failureMessage: ch.failureMessage ?? null, updatedAt: new Date(),
    }).where(eq(s.shift4SandboxTransactions.id, t.id)).returning();
    return { txn: u!, changed: true, message: `Shift4 says: ${ch.status}${ch.captured ? ", captured" : ""}${ch.amountRefunded ? `, refunded ${(ch.amountRefunded / 100).toFixed(2)}` : ""}` };
  }
  if (t.kind === "charge" && t.status === "unknown" && t.requestEnc) {
    const body = JSON.parse(c.secrets.open(t.requestEnc));
    const r = await client.createCharge(body, `${t.requestKey}:charge`);
    const txn = await applyCharge(c, t, r, { amountCents: body.amountCents, currency: body.currency, captured: body.captured }, correlationId);
    if (txn.status !== "unknown") await c.db.update(s.shift4SandboxTransactions).set({ reconciledAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, t.id));
    return { txn, changed: txn.status !== "unknown", replayed: r.replayed, message: txn.status === "unknown" ? `Still unknown: ${r.message}` : `Shift4 ${r.replayed ? "had processed it" : "had not received it; processed now under the same Idempotency-Key"}: ${txn.status}` };
  }
  return { txn: t, changed: false, message: "Nothing Shift4 can be asked about for this entry" };
}

export async function listTransactions(db: Db, propertyId: string, o: { fake?: boolean; limit?: number } = {}) {
  return db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.propertyId, propertyId), o.fake === undefined ? sql`true` : eq(s.shift4SandboxTransactions.fake, o.fake)))
    .orderBy(desc(s.shift4SandboxTransactions.createdAt)).limit(o.limit ?? 200);
}

// ================================================================ Webhooks

const EVENT_ID = /^[A-Za-z0-9_-]{3,100}$/;

/** Which property a webhook URL token belongs to (only hashes are stored). */
export async function propertyForWebhookToken(db: Db, token: string) {
  if (!token || token.length < 20 || token.length > 100) return null;
  const [row] = await db.select({ propertyId: s.shift4SandboxSettings.propertyId }).from(s.shift4SandboxSettings).where(eq(s.shift4SandboxSettings.webhookTokenHash, hashToken(token)));
  return row?.propertyId ?? null;
}

export type WebhookOutcome = { httpStatus: number; status: "processed" | "duplicate" | "ignored" | "rejected" | "failed"; message: string; eventRowId: string | null };

/**
 * One webhook delivery. Only the event id is taken from the request; the event
 * itself is fetched from Shift4 with the secret key (Shift4 doesn't sign webhooks
 * and documents this as the way to trust them). Each event is processed once.
 * Answers: 200 processed / duplicate / ignored; 400 not a Shift4 event; 503 Shift4
 * couldn't be asked (Shift4 retries later).
 */
export async function handleWebhook(c: SbxCtx, body: unknown, sourceIp: string | null): Promise<WebhookOutcome> {
  const b = (body ?? {}) as Record<string, unknown>;
  const eventId = typeof b.id === "string" ? b.id : "";
  if (!EVENT_ID.test(eventId)) return { httpStatus: 400, status: "rejected", message: "No valid event id", eventRowId: null };
  const correlationId = randomUUID();
  const now = new Date();
  const [fresh] = await c.db.insert(s.shift4SandboxWebhookEvents).values({
    propertyId: c.propertyId, eventId, eventType: typeof b.type === "string" ? b.type.slice(0, 80) : null, sourceIp, correlationId, fake: c.fake,
    payloadSanitized: sanitize({ id: eventId, type: b.type ?? null, note: "Unverified delivery: only the id is used" }),
  }).onConflictDoNothing().returning();
  let ev = fresh;
  if (!ev) {
    const [prev] = await c.db.update(s.shift4SandboxWebhookEvents).set({ deliveryCount: sql`${s.shift4SandboxWebhookEvents.deliveryCount} + 1`, lastDeliveryAt: now })
      .where(and(eq(s.shift4SandboxWebhookEvents.propertyId, c.propertyId), eq(s.shift4SandboxWebhookEvents.eventId, eventId))).returning();
    ev = prev!;
    await c.db.insert(s.shift4ActivityLogs).values({ propertyId: c.propertyId, actorSystem: "Shift4 webhook", operation: "webhook_duplicate", environment: c.fake ? "sandbox_fake" : "sandbox", endpointCategory: "webhook", result: `repeat delivery #${ev.deliveryCount} (${ev.status})`, correlationId, webhookEventId: eventId, retryCount: ev.deliveryCount - 1, isTest: c.fake });
    if (ev.status === "processed" || ev.status === "ignored" || ev.status === "rejected") return { httpStatus: ev.status === "rejected" ? 400 : 200, status: "duplicate", message: `Event already ${ev.status}; not processed again`, eventRowId: ev.id };
  }
  if (!c.fake) await c.db.update(s.shift4SandboxSettings).set({ lastWebhookAt: now }).where(eq(s.shift4SandboxSettings.propertyId, c.propertyId));
  return processEvent(c, ev!, correlationId);
}

/** Fetch the event from Shift4 and apply it. Also used by "Process again" on a failed event. */
export async function processEvent(c: SbxCtx, ev: typeof s.shift4SandboxWebhookEvents.$inferSelect, correlationId = randomUUID()): Promise<WebhookOutcome> {
  const set = async (v: Partial<typeof s.shift4SandboxWebhookEvents.$inferInsert>) => { await c.db.update(s.shift4SandboxWebhookEvents).set(v).where(eq(s.shift4SandboxWebhookEvents.id, ev.id)); };
  let client: Shift4DeveloperSandboxClient;
  try { client = await clientFor({ ...c, correlationId, system: "Shift4 webhook" }, { webhookEventId: ev.eventId }); }
  catch (e: any) { await set({ status: "failed", error: e.message }); return { httpStatus: 503, status: "failed", message: e.message, eventRowId: ev.id }; }
  const r = await client.retrieveEvent(ev.eventId);
  if (r.kind === "unknown" || r.httpStatus === 401 || r.httpStatus === 403 || r.httpStatus === 429) {
    await set({ status: "failed", error: `Couldn't verify with Shift4: ${r.message}` });
    await recordError(c, "webhook_verify_failed", `Webhook ${ev.eventId}: couldn't verify with Shift4 (${r.message}). Shift4 will deliver it again.`, "webhook", null, correlationId, true);
    return { httpStatus: 503, status: "failed", message: r.message, eventRowId: ev.id };
  }
  if (r.kind !== "ok" || r.json?.id !== ev.eventId) {
    await set({ status: "rejected", verified: false, error: "Shift4 doesn't know this event: not trusted, nothing changed" });
    await recordError(c, "webhook_rejected", `Webhook ${ev.eventId} rejected: Shift4 has no such event (forged or wrong account)`, "webhook", null, correlationId);
    return { httpStatus: 400, status: "rejected", message: "Unknown event", eventRowId: ev.id };
  }
  // TODO(SHIFT4-DOCS): event object fields; { id, type, created, data } assumed (data = the charge / refund / dispute).
  const e = r.json;
  const data = e.data ?? {};
  const chargeId: string | null = data.objectType === "charge" ? data.id : typeof data.charge === "string" ? data.charge : data.charge?.id ?? data.chargeId ?? null;
  const created = typeof e.created === "number" ? new Date(e.created * 1000) : null;
  const base = { verified: true, eventType: String(e.type ?? ev.eventType ?? ""), eventCreatedAt: created, objectId: chargeId, payloadSanitized: sanitize(e) as any, error: null };
  const [txn] = chargeId ? await c.db.select().from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.propertyId, c.propertyId), eq(s.shift4SandboxTransactions.shift4Id, chargeId), eq(s.shift4SandboxTransactions.kind, "charge"), sql`${s.shift4SandboxTransactions.operation} in ('authorization','sale')`)).limit(1) : [];
  if (!txn) {
    await set({ ...base, status: "ignored", processedAt: new Date(), error: chargeId ? "No OnePMS sandbox charge with this id" : "Not about a charge" });
    return { httpStatus: 200, status: "ignored", message: "Verified; not about a OnePMS sandbox charge", eventRowId: ev.id };
  }
  const links = { transactionId: txn.id, reservationId: txn.reservationId, folioId: txn.folioId, guestId: txn.guestId };
  // Out of order: an older event never overwrites state from a newer one.
  if (created && txn.lastEventAt && created < txn.lastEventAt) {
    await set({ ...base, ...links, status: "ignored", processedAt: new Date(), error: "Older than an event already applied (out of order): state not changed" });
    return { httpStatus: 200, status: "ignored", message: "Out of order; kept the newer state", eventRowId: ev.id };
  }
  const ch = data.objectType === "charge" ? data : data.charge && typeof data.charge === "object" ? data.charge : null;
  if (ch && ch.objectType === "charge") {
    await c.db.update(s.shift4SandboxTransactions).set({
      status: ch.status === "successful" ? "succeeded" : ch.status === "failed" ? "failed" : txn.status, captured: !!ch.captured, refundedCents: Number(ch.amountRefunded ?? txn.refundedCents ?? 0),
      needsReconciliation: false, reconciledAt: txn.needsReconciliation ? new Date() : txn.reconciledAt, lastEventAt: created ?? new Date(), updatedAt: new Date(),
    }).where(eq(s.shift4SandboxTransactions.id, txn.id));
  } else {
    await c.db.update(s.shift4SandboxTransactions).set({ lastEventAt: created ?? new Date(), updatedAt: new Date() }).where(eq(s.shift4SandboxTransactions.id, txn.id));
  }
  await set({ ...base, ...links, status: "processed", processedAt: new Date() });
  return { httpStatus: 200, status: "processed", message: `${base.eventType} applied`, eventRowId: ev.id };
}

export async function listWebhookEvents(db: Db, propertyId: string, limit = 200) {
  return db.select({
    e: s.shift4SandboxWebhookEvents, confirmationNumber: s.reservations.confirmationNumber, folioNumber: s.folios.folioNumber,
    txnOperation: s.shift4SandboxTransactions.operation, txnAmount: s.shift4SandboxTransactions.amountCents,
  }).from(s.shift4SandboxWebhookEvents)
    .leftJoin(s.reservations, eq(s.reservations.id, s.shift4SandboxWebhookEvents.reservationId))
    .leftJoin(s.folios, eq(s.folios.id, s.shift4SandboxWebhookEvents.folioId))
    .leftJoin(s.shift4SandboxTransactions, eq(s.shift4SandboxTransactions.id, s.shift4SandboxWebhookEvents.transactionId))
    .where(eq(s.shift4SandboxWebhookEvents.propertyId, propertyId)).orderBy(desc(s.shift4SandboxWebhookEvents.receivedAt)).limit(limit);
}

/** Clear Sandbox Test Data: sandbox transactions, webhook events and sandbox errors (the activity log is permanent). */
export async function clearSandboxData(db: Db, propertyId: string) {
  return db.transaction(async (tx) => {
    const ev = await tx.delete(s.shift4SandboxWebhookEvents).where(eq(s.shift4SandboxWebhookEvents.propertyId, propertyId)).returning({ id: s.shift4SandboxWebhookEvents.id });
    const er = await tx.delete(s.shift4Errors).where(and(eq(s.shift4Errors.propertyId, propertyId), eq(s.shift4Errors.environment, "sandbox"))).returning({ id: s.shift4Errors.id });
    const tr = await tx.delete(s.shift4SandboxTransactions).where(eq(s.shift4SandboxTransactions.propertyId, propertyId)).returning({ id: s.shift4SandboxTransactions.id });
    return { transactions: tr.length, events: ev.length, errors: er.length };
  });
}
