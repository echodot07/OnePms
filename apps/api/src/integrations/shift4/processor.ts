/**
 * The card processor OnePMS uses for every card payment: per hotel, the fake
 * Shift4 (MOCK), Shift4's certification system, or production (only after
 * certification is recorded as approved and production was enabled).
 *
 * Every Shift4 operation is saved (shift4_transactions + links), every call
 * is logged sanitized (shift4_activity_logs), and every problem is listed
 * (shift4_errors). Payments are never retried automatically.
 */
import { and, desc, eq, isNull } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../../mfa.js";
import { SimulatedShift4, type CardRequest, type PaymentProcessor, type ProcessorMode, type ProcessorResult } from "../shift4.js";
import { clientGuid, mask, MOCK_CLIENT_GUID, type Shift4Environment } from "./config.js";
import { httpsTransport, Shift4Client, type Activity, type Operation, type Outcome, type PaymentInput, type Transport } from "./client.js";
import { mockShift4 } from "./mock.js";

export type Connection = typeof s.shift4Connections.$inferSelect;

export async function ensureShift4Connection(db: Db, propertyId: string): Promise<Connection> {
  const [c] = await db.select().from(s.shift4Connections).where(eq(s.shift4Connections.propertyId, propertyId));
  if (c) return c;
  await db.insert(s.shift4Connections).values({ propertyId }).onConflictDoNothing();
  return (await db.select().from(s.shift4Connections).where(eq(s.shift4Connections.propertyId, propertyId)))[0]!;
}

export async function activeToken(db: Db, secrets: SecretBox, propertyId: string, env: Shift4Environment) {
  const [t] = await db.select().from(s.shift4MerchantTokens).where(and(eq(s.shift4MerchantTokens.propertyId, propertyId), eq(s.shift4MerchantTokens.environment, env), isNull(s.shift4MerchantTokens.revokedAt)))
    .orderBy(desc(s.shift4MerchantTokens.obtainedAt)).limit(1);
  if (!t) return null;
  try { return { row: t, accessToken: secrets.open(t.accessTokenEnc) }; } catch { return null; }
}

/** Saves a new Access Token (encrypted) and retires the old one for that environment. */
export async function storeToken(db: Db, secrets: SecretBox, x: { propertyId: string; environment: Shift4Environment; accessToken: string; userId: string | null; correlationId: string }) {
  return db.transaction(async (tx) => {
    await tx.update(s.shift4MerchantTokens).set({ revokedAt: new Date(), revokedBy: x.userId, revokeReason: "Replaced by a new Access Token" })
      .where(and(eq(s.shift4MerchantTokens.propertyId, x.propertyId), eq(s.shift4MerchantTokens.environment, x.environment), isNull(s.shift4MerchantTokens.revokedAt)));
    const [row] = await tx.insert(s.shift4MerchantTokens).values({
      propertyId: x.propertyId, environment: x.environment, accessTokenEnc: secrets.seal(x.accessToken), tokenHint: mask(x.accessToken), correlationId: x.correlationId, obtainedBy: x.userId,
    }).returning();
    return row!;
  });
}

/** MOCK needs no Auth Token: OnePMS exchanges a mock one with the fake Shift4 (the real exchange code path). */
export async function ensureMockToken(db: Db, secrets: SecretBox, propertyId: string, log?: (a: Activity) => Promise<void>) {
  const existing = await activeToken(db, secrets, propertyId, "mock");
  if (existing) return existing;
  const any = await db.select({ id: s.shift4MerchantTokens.id }).from(s.shift4MerchantTokens).where(and(eq(s.shift4MerchantTokens.propertyId, propertyId), eq(s.shift4MerchantTokens.environment, "mock"))).limit(1);
  if (any.length) return null; // a mock token was revoked on purpose: reauthorize in the Connection tab
  const client = new Shift4Client({ environment: "mock", accessToken: null, timeoutMs: 5000, transport: mockShift4(), ...(log ? { onActivity: log } : {}) });
  const r = await client.exchangeAccessToken("MOCK-AUTH-TOKEN", MOCK_CLIENT_GUID);
  if (!r.ok) return null;
  await storeToken(db, secrets, { propertyId, environment: "mock", accessToken: r.accessToken, userId: null, correlationId: client.correlationId });
  return activeToken(db, secrets, propertyId, "mock");
}

export async function certificationStatus(db: Db, propertyId: string) {
  const [c] = await db.select().from(s.shift4CertificationStatus).where(eq(s.shift4CertificationStatus.propertyId, propertyId));
  return c ?? null;
}

const modeOf = (env: string): ProcessorMode => (env === "production" ? "production" : env === "certification" ? "sandbox" : "simulate");

export function activityWriter(db: Db, base: { propertyId: string; environment: Shift4Environment; userId?: string | null; system?: string | null; reservationId?: string | null; folioId?: string | null; deviceId?: string | null; isTest?: boolean }) {
  return async (a: Activity) => {
    await db.insert(s.shift4ActivityLogs).values({
      propertyId: base.propertyId, actorUserId: base.userId ?? null, actorSystem: base.userId ? null : base.system ?? "OnePMS", operation: a.operation, environment: base.environment,
      endpointCategory: a.category, method: a.method, path: a.path, invoice: a.invoice, reservationId: base.reservationId ?? null, folioId: base.folioId ?? null,
      amountCents: a.amountCents, deviceId: base.deviceId ?? null, httpStatus: a.httpStatus, result: a.result, durationMs: a.durationMs, retryCount: a.retryCount,
      correlationId: a.correlationId, requestSanitized: a.requestSanitized, responseSanitized: a.responseSanitized, isTest: !!base.isTest,
    });
  };
}

type Fail = { code: string; kind: string; message: string };

export class Shift4Processor implements PaymentProcessor {
  private sim = new SimulatedShift4();
  constructor(private db: Db, private secrets: SecretBox, private real: Transport = httpsTransport) {}

  async modeFor(propertyId: string) {
    return modeOf((await ensureShift4Connection(this.db, propertyId)).environment);
  }

  sale(r: CardRequest) { return this.run("sale", r); }
  authorize(r: CardRequest) { return this.run("authorization", r); }
  capture(r: CardRequest) { return this.run("capture", r); }
  refund(r: CardRequest) { return this.run("refund", r); }
  void(r: CardRequest) { return this.run("void", r); }
  incrementalAuthorize(r: CardRequest) { return this.run("incremental", r); }

  private async links(folioId: string | null | undefined) {
    if (!folioId) return { reservationId: null, guestId: null };
    const [f] = await this.db.select({ reservationId: s.folios.reservationId, guestId: s.folios.guestId }).from(s.folios).where(eq(s.folios.id, folioId));
    return { reservationId: f?.reservationId ?? null, guestId: f?.guestId ?? null };
  }

  /** The Shift4 transaction a capture / void / refund / increment refers to. */
  private async parentOf(propertyId: string, invoice: string | null | undefined) {
    if (!invoice) return null;
    const [p] = await this.db.select().from(s.shift4Transactions).where(and(eq(s.shift4Transactions.propertyId, propertyId), eq(s.shift4Transactions.invoice, invoice), eq(s.shift4Transactions.status, "approved")))
      .orderBy(desc(s.shift4Transactions.createdAt)).limit(1);
    return p ?? null;
  }

  private async run(op: Exclude<Operation, "access_token" | "lookup">, r: CardRequest): Promise<ProcessorResult> {
    if (!r.propertyId) return op === "incremental" ? this.sim.incrementalAuthorize(r) : op === "authorization" ? this.sim.authorize(r) : this.sim[op](r);
    const db = this.db;
    const pid = r.propertyId;
    const conn = await ensureShift4Connection(db, pid);
    const env = conn.environment as Shift4Environment;
    const { reservationId, guestId } = await this.links(r.folioId);
    const fail = async (f: Fail): Promise<ProcessorResult> => {
      await db.insert(s.shift4Errors).values({ propertyId: pid, kind: f.kind, message: f.message, operation: op, isTest: !!r.isTest });
      return { status: "error", processorReference: null, authCode: null, responseCode: f.code, responseMessage: f.message, token: null };
    };

    // Duplicate protection: one Shift4 call per request (operation + OnePMS idempotency key).
    const requestKey = r.idempotencyKey ? `${op}:${r.idempotencyKey}` : null;
    if (requestKey) {
      const [dup] = await db.select().from(s.shift4Transactions).where(and(eq(s.shift4Transactions.propertyId, pid), eq(s.shift4Transactions.requestKey, requestKey)));
      if (dup) {
        await db.insert(s.shift4Errors).values({ propertyId: pid, transactionId: dup.id, correlationId: dup.correlationId, kind: "duplicate_prevented", message: "The same payment was sent twice; Shift4 was not called again", operation: op, isTest: !!r.isTest });
        return { status: dup.status === "approved" ? "approved" : dup.status === "declined" ? "declined" : dup.status === "unknown" ? "unknown" : "error", processorReference: dup.invoice, authCode: null, responseCode: dup.responseCode ?? "DUP", responseMessage: dup.responseText ?? "Already sent", token: null };
      }
    }
    if (env === "production") {
      const cert = await certificationStatus(db, pid);
      if (!conn.productionEnabledAt || cert?.status !== "production_enabled") return fail({ code: "BLOCKED", kind: "invalid_request", message: "Shift4 production is blocked until certification is approved and production is enabled" });
    }
    const log = activityWriter(db, { propertyId: pid, environment: env, userId: r.userId ?? null, reservationId, folioId: r.folioId ?? null, isTest: !!r.isTest });
    const token = env === "mock" ? await ensureMockToken(db, this.secrets, pid, log) : await activeToken(db, this.secrets, pid, env);
    if (!token) return fail({ code: "NO_TOKEN", kind: "auth_failure", message: `Shift4 ${env} isn't connected: reauthorize the merchant (Integrations → Shift4 → Connection).` });

    // Which card: parent transaction (capture/void/refund/increment), card on file, or the station's terminal.
    const parent = await this.parentOf(pid, r.parentReference);
    let cardToken = r.token ?? null;
    if (!cardToken && parent?.tokenEnc && (op === "refund" || op === "capture" || op === "incremental")) { try { cardToken = this.secrets.open(parent.tokenEnc); } catch { cardToken = null; } }
    let terminalId: string | null = null, deviceId: string | null = null;
    if (!cardToken && (op === "sale" || op === "authorization")) {
      if (conn.method === "host_direct") return fail({ code: "NO_CARD", kind: "invalid_request", message: "Host Direct can only charge a card on file. Use Commerce Engine (Cloud) or Hybrid for card-present payments." });
      const [dev] = r.stationId ? await db.select().from(s.shift4Devices).where(and(eq(s.shift4Devices.propertyId, pid), eq(s.shift4Devices.stationId, r.stationId), eq(s.shift4Devices.environment, env), eq(s.shift4Devices.enabled, true))).limit(1) : [];
      if (dev) { terminalId = dev.terminalId; deviceId = dev.id; }
      else if (env === "mock") terminalId = "MOCK-TERMINAL";
      else return fail({ code: "NO_DEVICE", kind: "device_unavailable", message: "No Shift4 terminal is set up for this station (Integrations → Shift4 → Devices)." });
    }
    if (op === "refund" && !cardToken) return fail({ code: "NO_CARD", kind: "refund_failed", message: "The original card's Shift4 token isn't known, so the refund can't go back to it. TODO(SHIFT4-DOCS): refund by invoice." });

    const client = new Shift4Client({
      environment: env, accessToken: token.accessToken, timeoutMs: conn.timeoutSeconds * 1000,
      transport: env === "mock" ? mockShift4({ brand: r.cardBrand ?? null, last4: r.cardLast4 ?? null }) : this.real,
      onActivity: activityWriter(db, { propertyId: pid, environment: env, userId: r.userId ?? null, reservationId, folioId: r.folioId ?? null, deviceId, isTest: !!r.isTest }),
    });
    const input: PaymentInput = { amountCents: r.amountCents, token: cardToken, terminalId, parentInvoice: r.parentReference ?? null };
    const calls: Record<typeof op, () => Promise<Outcome>> = {
      sale: () => client.sale(input), authorization: () => client.authorize(input), capture: () => client.capture(input),
      refund: () => client.refund(input), void: () => client.void(input), incremental: () => client.incremental(input),
    };
    const out = await calls[op]();

    // Save the transaction, its links and any error.
    const [row] = await db.insert(s.shift4Transactions).values({
      propertyId: pid, paymentTransactionId: r.paymentTransactionId ?? null, operation: op, requestKey, invoice: out.invoice, parentInvoice: r.parentReference ?? null,
      amountCents: r.amountCents, approvedCents: out.approvedCents, cardBrand: out.cardBrand ?? r.cardBrand ?? parent?.cardBrand ?? null, cardLast4: out.cardLast4 ?? r.cardLast4 ?? parent?.cardLast4 ?? null,
      tokenRef: out.token ? mask(out.token) : cardToken ? mask(cardToken) : null, tokenEnc: out.token ? this.secrets.seal(out.token) : parent?.tokenEnc ?? null,
      status: out.status, needsReconciliation: out.needsReconciliation || out.status === "partial", responseCode: out.responseCode, responseText: out.responseText, httpStatus: out.httpStatus,
      environment: env, deviceId, employeeId: r.userId ?? null, correlationId: client.correlationId, isTest: !!r.isTest,
    }).returning();
    await db.insert(s.shift4TransactionLinks).values({ transactionId: row!.id, reservationId, folioId: r.folioId ?? null, guestId });
    if (out.errorKind) {
      const kind = out.errorKind === "declined" ? "declined" : op === "refund" && out.status === "error" ? "refund_failed" : op === "capture" && out.status === "error" ? "capture_failed" : op === "incremental" && out.status === "error" ? "incremental_failed" : out.errorKind;
      await db.insert(s.shift4Errors).values({ propertyId: pid, transactionId: row!.id, correlationId: client.correlationId, kind, message: out.responseText, operation: op, retryable: out.status === "unknown", isTest: !!r.isTest });
    }
    if (out.errorKind === "token_revoked") {
      await db.update(s.shift4MerchantTokens).set({ revokedAt: new Date(), revokeReason: "Shift4 refused the Access Token" }).where(eq(s.shift4MerchantTokens.id, token.row.id));
    }

    const status = out.status === "approved" ? "approved" : out.status === "declined" ? "declined" : out.status === "unknown" ? "unknown" : "error";
    const message = out.status === "partial"
      ? `Only part was approved${out.approvedCents != null ? ` (${(out.approvedCents / 100).toFixed(2)})` : ""}. It's held at Shift4: void it in Integrations → Shift4 → Payments and take the payment another way. TODO(SHIFT4-DOCS): partial approvals.`
      : out.responseText;
    return {
      status, processorReference: out.invoice, authCode: out.authCode, responseCode: out.responseCode, responseMessage: message, token: out.token,
      ...(out.cardBrand ? { cardBrand: out.cardBrand } : {}), ...(out.cardLast4 ? { cardLast4: out.cardLast4 } : {}),
    };
  }
}

/** Real Client GUID for certification/production; the mock one only for MOCK. */
export const guidFor = (env: Shift4Environment) => (env === "mock" ? MOCK_CLIENT_GUID : clientGuid());
