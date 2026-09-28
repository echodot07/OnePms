/**
 * Integrations → Shift4 (not certified). Connection, Access Token Exchange,
 * devices, payments, activity, errors, Test Center and certification.
 *
 * Secrets: the Client GUID lives only in the server's environment; the Auth
 * Token passes through once and is never stored; Access Tokens are stored
 * encrypted. None of them is ever returned to the browser or logged.
 * Configuration is Owner-only (shift4.config); every change is audited.
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, desc, eq, gte, ilike, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { resolveUnknownPayment } from "../domain/folio.js";
import { API_URL, AVAILABLE_METHODS, clientGuid, ENVIRONMENTS, METHODS, sanitize, type Shift4Environment } from "../integrations/shift4/config.js";
import { httpsTransport, Shift4Client, type Transport } from "../integrations/shift4/client.js";
import { mockShift4 } from "../integrations/shift4/mock.js";
import { activeToken, activityWriter, ensureMockToken, ensureShift4Connection, guidFor, storeToken, Shift4Processor } from "../integrations/shift4/processor.js";
import { CHECKLIST, CONFIRM_PRODUCTION, DISCLAIMER, ensureCertStatus, parseScript, productionReadiness, STATUSES, testResults } from "../integrations/shift4/certification.js";
import { runTest, TEST_KEYS, TESTS } from "../integrations/shift4/testCenter.js";

const Id = z.object({ id: z.uuid() });
export const CERT_CREDENTIALS_MISSING = "Shift4 certification credentials required. Request Client GUID and certification Auth Token from your Shift4 API Analyst.";
export const PMS_CREDENTIALS_MISSING = "Official Shift4 PMS certification credentials not configured.";
const REAL_ENVS = ["certification", "production"] as const;

export const shift4Routes = (ctx: Ctx, real: Transport = httpsTransport): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const owner = (auth: AuthContext) => { if (auth.roleName !== "Owner") throw new HttpError(403, "Only the Owner can change Shift4 settings"); };
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, after: object, before?: object) =>
    db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "integration", subjectId: "shift4", after, ...(before ? { before } : {}), ipAddress: req.ip }));
  const transportFor = (env: Shift4Environment) => (env === "mock" ? mockShift4() : real);

  // Simple rate limit for credential and test endpoints (per user).
  const hits = new Map<string, number[]>();
  const limit = (auth: AuthContext, what: string, n = 10) => {
    const now = Date.now();
    const k = `${auth.user.id}:${what}`;
    const list = (hits.get(k) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= n) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
    list.push(now); hits.set(k, list);
  };

  const tokenView = async (pid: string, env: Shift4Environment) => {
    const [t] = await db.select({ hint: s.shift4MerchantTokens.tokenHint, at: s.shift4MerchantTokens.obtainedAt }).from(s.shift4MerchantTokens)
      .where(and(eq(s.shift4MerchantTokens.propertyId, pid), eq(s.shift4MerchantTokens.environment, env), isNull(s.shift4MerchantTokens.revokedAt))).limit(1);
    return t ? { configured: true, hint: t.hint, obtainedAt: t.at } : { configured: false, hint: null, obtainedAt: null };
  };

  // ================================================================ Connection
  app.get("/shift4", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const conn = await ensureShift4Connection(db, auth.propertyId);
    const cert = await ensureCertStatus(db, auth.propertyId);
    const [counts] = await db.select({
      openErrors: sql<number>`count(*) filter (where ${s.shift4Errors.resolvedAt} is null and not ${s.shift4Errors.isTest} and ${s.shift4Errors.environment} is null)::int`,
    }).from(s.shift4Errors).where(eq(s.shift4Errors.propertyId, auth.propertyId));
    const [rec] = await db.select({ n: sql<number>`count(*)::int` }).from(s.shift4Transactions)
      .where(and(eq(s.shift4Transactions.propertyId, auth.propertyId), eq(s.shift4Transactions.needsReconciliation, true), isNull(s.shift4Transactions.reconciledAt), eq(s.shift4Transactions.isTest, false)));
    return {
      connection: { environment: conn.environment, method: conn.method, timeoutSeconds: conn.timeoutSeconds, productionEnabledAt: conn.productionEnabledAt },
      environments: ENVIRONMENTS, methods: METHODS, availableMethods: AVAILABLE_METHODS, urls: { certification: API_URL.certification, production: API_URL.production },
      clientGuidConfigured: !!clientGuid(),
      credentialsMessage: clientGuid() && (await activeToken(db, ctx.secrets, auth.propertyId, "certification")) ? null : `${PMS_CREDENTIALS_MISSING} ${CERT_CREDENTIALS_MISSING}`,
      tokens: { mock: await tokenView(auth.propertyId, "mock"), certification: await tokenView(auth.propertyId, "certification"), production: await tokenView(auth.propertyId, "production") },
      certificationStatus: cert.status, openErrors: counts?.openErrors ?? 0, needsReconciliation: rec?.n ?? 0,
      can: { config: auth.permissions.has("shift4.config") && auth.roleName === "Owner", logs: auth.permissions.has("shift4.logs"), reconcile: auth.permissions.has("shift4.reconcile") },
    };
  });

  /** Environment (MOCK / CERTIFICATION; production only through activation), method and timeout. */
  app.put("/shift4/connection", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const b = z.object({ environment: z.enum(["mock", "certification"]), method: z.enum(METHODS), timeoutSeconds: z.number().int().min(10).max(180) }).parse(req.body);
    if (!AVAILABLE_METHODS.includes(b.method)) throw new HttpError(400, "UTG and on-premise Commerce Engine aren't available: OnePMS only calls Shift4's own hosts");
    const conn = await ensureShift4Connection(db, auth.propertyId);
    if (conn.environment === "production") throw new HttpError(409, "Production is on. Use Turn off production first.");
    // CERTIFICATION needs the Client GUID (server) and a certification Access Token (which only a successful exchange gives).
    if (b.environment === "certification" && conn.environment !== "certification" && (!clientGuid() || !(await activeToken(db, ctx.secrets, auth.propertyId, "certification")))) {
      throw new HttpError(409, CERT_CREDENTIALS_MISSING);
    }
    await db.update(s.shift4Connections).set({ ...b, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4Connections.id, conn.id));
    await audit(auth, req, "shift4.connection_updated", b, { environment: conn.environment, method: conn.method, timeoutSeconds: conn.timeoutSeconds });
    return { ok: true };
  });

  /**
   * Access Token Exchange: Client GUID (server) + Auth Token (typed) → Access Token (stored encrypted).
   * The Auth Token is never stored; after a production exchange it is discarded immediately.
   */
  app.post("/shift4/access-token", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    limit(auth, "token", 5);
    const b = z.object({ environment: z.enum(REAL_ENVS), authToken: z.string().trim().min(8, "paste the Auth Token").max(1000) }).parse(req.body);
    let authToken: string | null = b.authToken;
    const guid = guidFor(b.environment);
    const client = new Shift4Client({ environment: b.environment, accessToken: null, timeoutMs: 30_000, transport: real, onActivity: activityWriter(db, { propertyId: auth.propertyId, environment: b.environment, userId: auth.user.id }) });
    const result = guid ? await client.exchangeAccessToken(authToken, guid) : { ok: false as const, message: "OnePMS's Client GUID isn't configured on the server (TODO(SHIFT4-ANALYST))", httpStatus: null };
    authToken = null; // discard: never stored, never logged (production and certification alike)
    await audit(auth, req, result.ok ? "shift4.access_token_exchanged" : "shift4.access_token_failed", { environment: b.environment, correlationId: client.correlationId, ...(result.ok ? {} : { reason: result.message }) });
    if (b.environment === "certification") {
      await db.insert(s.shift4CertificationRuns).values({ propertyId: auth.propertyId, testKey: "auth_exchange", mode: "certification", result: result.ok ? "passed" : "failed", details: { message: result.ok ? "Access Token received" : result.message }, correlationId: client.correlationId, createdBy: auth.user.id });
    }
    if (!result.ok) {
      await db.insert(s.shift4Errors).values({ propertyId: auth.propertyId, correlationId: client.correlationId, kind: "auth_failure", message: result.message, operation: "access_token" });
      throw new HttpError(result.httpStatus == null && !guid ? 400 : 502, result.message);
    }
    const row = await storeToken(db, ctx.secrets, { propertyId: auth.propertyId, environment: b.environment, accessToken: result.accessToken, userId: auth.user.id, correlationId: client.correlationId });
    return { ok: true, environment: b.environment, hint: row.tokenHint, obtainedAt: row.obtainedAt, correlationId: client.correlationId };
  });

  /** Disconnect: the Access Token stops being used (kept encrypted in the history as revoked). */
  app.post("/shift4/disconnect", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const b = z.object({ environment: z.enum(ENVIRONMENTS), reason: z.string().trim().min(3, "say why").max(300) }).parse(req.body);
    const conn = await ensureShift4Connection(db, auth.propertyId);
    if (b.environment === "production" && conn.environment === "production") throw new HttpError(409, "Turn off production before disconnecting its merchant account");
    const rows = await db.update(s.shift4MerchantTokens).set({ revokedAt: new Date(), revokedBy: auth.user.id, revokeReason: b.reason })
      .where(and(eq(s.shift4MerchantTokens.propertyId, auth.propertyId), eq(s.shift4MerchantTokens.environment, b.environment), isNull(s.shift4MerchantTokens.revokedAt))).returning({ id: s.shift4MerchantTokens.id });
    if (!rows.length) throw new HttpError(404, "No merchant is connected for that environment");
    await audit(auth, req, "shift4.merchant_disconnected", { environment: b.environment, reason: b.reason });
    return { ok: true };
  });

  /** Asks Shift4 about an invoice that doesn't exist: proves address, certificate and token work. */
  app.post("/shift4/test-connection", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    limit(auth, "test-connection");
    const conn = await ensureShift4Connection(db, auth.propertyId);
    const env = conn.environment as Shift4Environment;
    const tok = env === "mock" ? await ensureMockToken(db, ctx.secrets, auth.propertyId) : await activeToken(db, ctx.secrets, auth.propertyId, env);
    if (!tok) return { ok: false, message: `No ${env} merchant Access Token. Exchange an Auth Token first.` };
    const client = new Shift4Client({ environment: env, accessToken: tok.accessToken, timeoutMs: 20_000, transport: transportFor(env), onActivity: activityWriter(db, { propertyId: auth.propertyId, environment: env, userId: auth.user.id }) });
    const started = Date.now();
    const r = await client.lookup("0000000000"); // TODO(SHIFT4-DOCS): use Shift4's documented connectivity check if there is one
    const refused = r.errorKind === "token_revoked";
    const reached = !["communication", "tls", "timeout"].includes(r.errorKind ?? "") && r.responseCode !== "LOOKUP_FAILED";
    const ok = reached && !refused;
    await audit(auth, req, "shift4.connection_tested", { environment: env, ok, code: r.responseCode, correlationId: client.correlationId });
    return { ok, ms: Date.now() - started, message: ok ? `Connected to Shift4 ${env.toUpperCase()} (the test invoice answered: ${r.responseText})` : r.responseText };
  });

  // ================================================================ Devices (manual entry; TODO(SHIFT4-DOCS): device discovery/provisioning endpoint)
  app.get("/shift4/devices", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    return db.select({ d: s.shift4Devices, station: s.stations.name }).from(s.shift4Devices).leftJoin(s.stations, eq(s.stations.id, s.shift4Devices.stationId))
      .where(eq(s.shift4Devices.propertyId, auth.propertyId)).orderBy(s.shift4Devices.name).then((rows) => rows.map((r) => ({ ...r.d, stationName: r.station })));
  });
  const DeviceBody = z.object({
    terminalId: z.string().trim().min(1).max(60).regex(/^[\w.:-]+$/, "letters, numbers, . : - _ only"), name: z.string().trim().min(1).max(60),
    location: z.string().trim().max(80).nullable().optional(), stationId: z.uuid().nullable().optional(), environment: z.enum(["mock", "certification", "production"]), enabled: z.boolean().default(true),
  });
  app.post("/shift4/devices", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const b = DeviceBody.parse(req.body);
    if (b.stationId) {
      const [st] = await db.select({ id: s.stations.id }).from(s.stations).where(and(eq(s.stations.id, b.stationId), eq(s.stations.propertyId, auth.propertyId)));
      if (!st) throw new HttpError(404, "Station not found");
    }
    const [row] = await db.insert(s.shift4Devices).values({ propertyId: auth.propertyId, ...b, location: b.location ?? null, stationId: b.stationId ?? null, isTest: b.environment !== "production", createdBy: auth.user.id })
      .onConflictDoNothing().returning();
    if (!row) throw new HttpError(409, "That terminal is already listed for this environment");
    await audit(auth, req, "shift4.device_added", { terminalId: b.terminalId, name: b.name, environment: b.environment });
    return row;
  });
  app.put("/shift4/devices/:id", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const { id } = Id.parse(req.params);
    const b = DeviceBody.parse(req.body);
    const [row] = await db.update(s.shift4Devices).set({ ...b, location: b.location ?? null, stationId: b.stationId ?? null, isTest: b.environment !== "production", updatedAt: new Date() })
      .where(and(eq(s.shift4Devices.id, id), eq(s.shift4Devices.propertyId, auth.propertyId))).returning();
    if (!row) throw new HttpError(404, "Device not found");
    await audit(auth, req, "shift4.device_updated", { id, ...b });
    return row;
  });

  // ================================================================ Payments
  const TxnQuery = z.object({
    q: z.string().trim().max(80).optional(), last4: z.string().regex(/^\d{1,4}$/).optional(), status: z.string().max(20).optional(),
    from: z.iso.date().optional(), to: z.iso.date().optional(), amount: z.coerce.number().min(0).optional(), tests: z.enum(["0", "1"]).default("0"), limit: z.coerce.number().int().min(1).max(500).default(200),
  });
  app.get("/shift4/transactions", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = TxnQuery.parse(req.query);
    const t = s.shift4Transactions;
    const like = q.q ? `%${q.q}%` : null;
    const rows = await db.select({
      id: t.id, createdAt: t.createdAt, operation: t.operation, invoice: t.invoice, parentInvoice: t.parentInvoice, amountCents: t.amountCents, approvedCents: t.approvedCents,
      currency: t.currency, cardBrand: t.cardBrand, cardLast4: t.cardLast4, tokenRef: t.tokenRef, status: t.status, needsReconciliation: t.needsReconciliation, reconciledAt: t.reconciledAt,
      responseCode: t.responseCode, responseText: t.responseText, httpStatus: t.httpStatus, environment: t.environment, isTest: t.isTest, correlationId: t.correlationId,
      paymentTransactionId: t.paymentTransactionId, employee: s.users.displayName, device: s.shift4Devices.name,
      reservationId: s.shift4TransactionLinks.reservationId, folioId: s.shift4TransactionLinks.folioId,
      confirmationNumber: s.reservations.confirmationNumber, folioNumber: s.folios.folioNumber, guest: sql<string | null>`${s.guests.firstName} || ' ' || ${s.guests.lastName}`,
    }).from(t)
      .leftJoin(s.shift4TransactionLinks, eq(s.shift4TransactionLinks.transactionId, t.id))
      .leftJoin(s.reservations, eq(s.reservations.id, s.shift4TransactionLinks.reservationId))
      .leftJoin(s.folios, eq(s.folios.id, s.shift4TransactionLinks.folioId))
      .leftJoin(s.guests, eq(s.guests.id, s.shift4TransactionLinks.guestId))
      .leftJoin(s.users, eq(s.users.id, t.employeeId))
      .leftJoin(s.shift4Devices, eq(s.shift4Devices.id, t.deviceId))
      .where(and(
        eq(t.propertyId, auth.propertyId), q.tests === "1" ? undefined : eq(t.isTest, false),
        like ? or(ilike(t.invoice, like), ilike(s.reservations.confirmationNumber, like), ilike(s.folios.folioNumber, like), ilike(sql`${s.guests.firstName} || ' ' || ${s.guests.lastName}`, like)) : undefined,
        q.last4 ? eq(t.cardLast4, q.last4.padStart(4, "0")) : undefined,
        q.status === "reconcile" ? and(eq(t.needsReconciliation, true), isNull(t.reconciledAt)) : q.status ? eq(t.status, q.status) : undefined,
        q.from ? gte(sql`(${t.createdAt})::date`, q.from) : undefined, q.to ? lte(sql`(${t.createdAt})::date`, q.to) : undefined,
        q.amount != null ? eq(t.amountCents, Math.round(q.amount * 100)) : undefined,
      )).orderBy(desc(t.createdAt)).limit(q.limit);
    return rows;
  });

  /**
   * Check with Shift4: look up the invoice of an UNKNOWN (or partial) transaction and record what Shift4 says.
   * An unknown OnePMS payment is then finished (folio posting) or closed as declined. Never re-sends a payment.
   */
  app.post("/shift4/transactions/:id/reconcile", { preHandler: can("shift4.reconcile") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth, "reconcile", 20);
    const { id } = Id.parse(req.params);
    const [t] = await db.select().from(s.shift4Transactions).where(and(eq(s.shift4Transactions.id, id), eq(s.shift4Transactions.propertyId, auth.propertyId)));
    if (!t) throw new HttpError(404, "Transaction not found");
    if (!t.invoice) throw new HttpError(409, "This transaction has no invoice number to look up");
    const env = t.environment as Shift4Environment;
    const tok = env === "mock" ? await ensureMockToken(db, ctx.secrets, auth.propertyId) : await activeToken(db, ctx.secrets, auth.propertyId, env);
    if (!tok) throw new HttpError(409, `No ${env} Access Token to ask Shift4 with. Reauthorize the merchant first.`);
    const client = new Shift4Client({ environment: env, accessToken: tok.accessToken, timeoutMs: 30_000, transport: transportFor(env), onActivity: activityWriter(db, { propertyId: auth.propertyId, environment: env, userId: auth.user.id, isTest: t.isTest }) });
    const r = await client.lookup(t.invoice);
    const known = r.status === "approved" || r.status === "declined" || (r.errorKind === "http_4xx" && /NOT FOUND/i.test(r.responseText));
    if (!known) return { resolved: false, message: `Shift4 couldn't confirm it yet: ${r.responseText}` };
    const final = r.status === "approved" ? "approved" : "declined";
    await db.update(s.shift4Transactions).set({ status: t.status === "partial" && final === "approved" ? "partial" : final, needsReconciliation: false, reconciledAt: new Date(), reconciledBy: auth.user.id,
      responseText: `${t.responseText ?? ""} → checked with Shift4: ${r.status === "approved" ? "approved" : "not found / not approved"}`, updatedAt: new Date() }).where(eq(s.shift4Transactions.id, t.id));
    await db.update(s.shift4Errors).set({ resolvedAt: new Date(), resolvedBy: auth.user.id, resolution: `Checked with Shift4: ${final}` }).where(and(eq(s.shift4Errors.transactionId, t.id), isNull(s.shift4Errors.resolvedAt)));
    let payment: Awaited<ReturnType<typeof resolveUnknownPayment>> | null = null;
    if (t.paymentTransactionId) {
      payment = await resolveUnknownPayment(db, t.paymentTransactionId, { status: final, processorReference: t.invoice, authCode: r.authCode, responseCode: r.responseCode, responseMessage: `Confirmed with Shift4: ${r.responseText}` }, auth.user.id);
    }
    await audit(auth, req, "shift4.transaction_reconciled", { transactionId: t.id, invoice: t.invoice, result: final, paymentUpdated: payment?.changed ?? false, folioPosted: payment?.posted ?? false });
    return { resolved: true, result: final, payment };
  });

  /** Void a Shift4 transaction that has no OnePMS payment to void it from (e.g. a partial approval or a test). */
  app.post("/shift4/transactions/:id/void", { preHandler: can("shift4.reconcile") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(3, "say why").max(300) }).parse(req.body);
    const [t] = await db.select().from(s.shift4Transactions).where(and(eq(s.shift4Transactions.id, id), eq(s.shift4Transactions.propertyId, auth.propertyId)));
    if (!t || !t.invoice) throw new HttpError(404, "Transaction not found");
    if (t.paymentTransactionId && t.status === "approved") throw new HttpError(409, "This belongs to a OnePMS payment: void it from the folio so the folio stays right");
    if (!["approved", "partial"].includes(t.status)) throw new HttpError(409, "Only approved or partially approved transactions can be voided");
    const r = await new Shift4Processor(db, ctx.secrets, real).void({ propertyId: auth.propertyId, idempotencyKey: `void:${t.id}`, amountCents: t.approvedCents ?? t.amountCents ?? 0, cardBrand: t.cardBrand ?? "", cardLast4: t.cardLast4 ?? "", parentReference: t.invoice, userId: auth.user.id, isTest: t.isTest });
    if (r.status === "approved") await db.update(s.shift4Transactions).set({ needsReconciliation: false, reconciledAt: new Date(), reconciledBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4Transactions.id, t.id));
    await audit(auth, req, "shift4.transaction_voided", { transactionId: t.id, invoice: t.invoice, result: r.status, reason });
    return { status: r.status, message: r.responseMessage };
  });

  // ================================================================ Activity
  app.get("/shift4/activity", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ tests: z.enum(["0", "1"]).default("0"), correlationId: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
    const a = s.shift4ActivityLogs;
    return db.select({
      id: a.id, createdAt: a.createdAt, operation: a.operation, environment: a.environment, endpointCategory: a.endpointCategory, method: a.method, path: a.path, invoice: a.invoice,
      reservationId: a.reservationId, folioId: a.folioId, amountCents: a.amountCents, deviceId: a.deviceId, httpStatus: a.httpStatus, result: a.result, durationMs: a.durationMs,
      retryCount: a.retryCount, correlationId: a.correlationId, isTest: a.isTest, actor: sql<string>`coalesce(${s.users.displayName}, ${a.actorSystem}, 'OnePMS')`, confirmationNumber: s.reservations.confirmationNumber,
    }).from(a).leftJoin(s.users, eq(s.users.id, a.actorUserId)).leftJoin(s.reservations, eq(s.reservations.id, a.reservationId))
      .where(and(eq(a.propertyId, auth.propertyId), q.tests === "1" ? undefined : eq(a.isTest, false), q.correlationId ? eq(a.correlationId, q.correlationId) : undefined))
      .orderBy(desc(a.createdAt)).limit(q.limit);
  });
  /** Sanitized request / response (stored sanitized; sanitized again on the way out). */
  app.get("/shift4/activity/:id", { preHandler: can("shift4.logs") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [a] = await db.select().from(s.shift4ActivityLogs).where(and(eq(s.shift4ActivityLogs.id, id), eq(s.shift4ActivityLogs.propertyId, auth.propertyId)));
    if (!a) throw new HttpError(404, "Not found");
    return { ...a, requestSanitized: sanitize(a.requestSanitized), responseSanitized: sanitize(a.responseSanitized) };
  });

  // ================================================================ Errors
  app.get("/shift4/errors", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ show: z.enum(["open", "all"]).default("open"), tests: z.enum(["0", "1"]).default("0") }).parse(req.query);
    const e = s.shift4Errors;
    return db.select({
      id: e.id, createdAt: e.createdAt, kind: e.kind, message: e.message, operation: e.operation, retryable: e.retryable, isTest: e.isTest, resolvedAt: e.resolvedAt, resolution: e.resolution,
      correlationId: e.correlationId, transactionId: e.transactionId, invoice: s.shift4Transactions.invoice, amountCents: s.shift4Transactions.amountCents, status: s.shift4Transactions.status,
      needsReconciliation: s.shift4Transactions.needsReconciliation, environment: e.environment, sandboxTransactionId: e.sandboxTransactionId,
      sandboxAmountCents: s.shift4SandboxTransactions.amountCents, sandboxNeedsReconciliation: s.shift4SandboxTransactions.needsReconciliation,
    }).from(e).leftJoin(s.shift4Transactions, eq(s.shift4Transactions.id, e.transactionId)).leftJoin(s.shift4SandboxTransactions, eq(s.shift4SandboxTransactions.id, e.sandboxTransactionId))
      .where(and(eq(e.propertyId, auth.propertyId), q.show === "open" ? isNull(e.resolvedAt) : undefined, q.tests === "1" ? undefined : eq(e.isTest, false)))
      .orderBy(desc(e.createdAt)).limit(300);
  });
  app.post("/shift4/errors/:id/resolve", { preHandler: can("shift4.reconcile") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { note } = z.object({ note: z.string().trim().min(5, "say what was done").max(500) }).parse(req.body);
    const [e] = await db.select().from(s.shift4Errors).where(and(eq(s.shift4Errors.id, id), eq(s.shift4Errors.propertyId, auth.propertyId)));
    if (!e) throw new HttpError(404, "Error not found");
    if (e.resolvedAt) throw new HttpError(409, "Already resolved");
    if (e.transactionId) {
      const [t] = await db.select({ n: s.shift4Transactions.needsReconciliation, r: s.shift4Transactions.reconciledAt }).from(s.shift4Transactions).where(eq(s.shift4Transactions.id, e.transactionId));
      if (t?.n && !t.r) throw new HttpError(409, "This payment's result is still unknown: use Check with Shift4 first");
    }
    await db.update(s.shift4Errors).set({ resolvedAt: new Date(), resolvedBy: auth.user.id, resolution: note }).where(eq(s.shift4Errors.id, id));
    await audit(auth, req, "shift4.error_resolved", { errorId: id, kind: e.kind, note });
    return { ok: true };
  });

  // ================================================================ Test Center
  app.get("/shift4/tests", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const conn = await ensureShift4Connection(db, auth.propertyId);
    const runs = await db.select().from(s.shift4CertificationRuns).where(eq(s.shift4CertificationRuns.propertyId, auth.propertyId)).orderBy(desc(s.shift4CertificationRuns.createdAt)).limit(200);
    return { environment: conn.environment, catalog: TESTS, results: (await testResults(db, auth.propertyId)).internal, runs, disclaimer: DISCLAIMER };
  });
  app.post("/shift4/tests/:key/run", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    limit(auth, "test", 60);
    const { key } = z.object({ key: z.enum(TEST_KEYS as [string, ...string[]]) }).parse(req.params);
    const { mode } = z.object({ mode: z.enum(["mock", "certification"]) }).parse(req.body ?? {});
    return runTest({ db, secrets: ctx.secrets, propertyId: auth.propertyId, userId: auth.user.id, key, mode, real });
  });
  app.post("/shift4/tests/run-all", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    limit(auth, "run-all", 5);
    const { mode } = z.object({ mode: z.enum(["mock", "certification"]) }).parse(req.body ?? {});
    const runs = [];
    for (const t of TESTS) runs.push(await runTest({ db, secrets: ctx.secrets, propertyId: auth.propertyId, userId: auth.user.id, key: t.key, mode, real }));
    await audit(auth, req, "shift4.tests_run", { mode, passed: runs.filter((r) => r.result === "passed").length, failed: runs.filter((r) => r.result === "failed").length, blocked: runs.filter((r) => r.result === "blocked").length });
    return { runs, passed: runs.filter((r) => r.result === "passed").length, failed: runs.filter((r) => r.result === "failed").length, blocked: runs.filter((r) => r.result === "blocked").length };
  });
  app.get("/shift4/tests/runs/:id", { preHandler: can("shift4.logs") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [r] = await db.select().from(s.shift4CertificationRuns).where(and(eq(s.shift4CertificationRuns.id, id), eq(s.shift4CertificationRuns.propertyId, auth.propertyId)));
    if (!r) throw new HttpError(404, "Not found");
    const activity = r.correlationId ? await db.select().from(s.shift4ActivityLogs).where(and(eq(s.shift4ActivityLogs.propertyId, auth.propertyId), eq(s.shift4ActivityLogs.correlationId, r.correlationId))).orderBy(s.shift4ActivityLogs.createdAt) : [];
    return { ...r, activity: activity.map((a) => ({ ...a, requestSanitized: sanitize(a.requestSanitized), responseSanitized: sanitize(a.responseSanitized) })) };
  });

  // ================================================================ Certification
  app.get("/shift4/certification", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const c = await ensureCertStatus(db, auth.propertyId);
    return {
      status: c, statuses: STATUSES, checklist: CHECKLIST.map(([key, label]) => ({ key, label, ...(((c.checklist ?? {}) as any)[key] ?? { done: false }) })),
      clientGuidConfigured: !!clientGuid(), tests: await testResults(db, auth.propertyId), readiness: await productionReadiness(db, ctx.secrets, auth.propertyId),
      disclaimer: DISCLAIMER, confirmText: CONFIRM_PRODUCTION,
    };
  });
  /** The Owner records what Shift4 says. "production_enabled" is only set by activation. */
  app.put("/shift4/certification", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const b = z.object({
      status: z.enum(STATUSES).refine((v) => v !== "production_enabled", "Production is enabled with Activate production"),
      analystName: z.string().trim().max(120).nullable(), caseRef: z.string().trim().max(120).nullable(), scriptReceived: z.boolean(),
      startDate: z.iso.date().nullable(), approvalDate: z.iso.date().nullable(), approvedBy: z.string().trim().max(120).nullable(), notes: z.string().max(4000).nullable(),
      checklist: z.record(z.enum(CHECKLIST.map(([k]) => k) as [string, ...string[]]), z.boolean()),
    }).parse(req.body);
    const before = await ensureCertStatus(db, auth.propertyId);
    if (before.status === "production_enabled") throw new HttpError(409, "Production is on. Turn it off before changing the certification record.");
    if (b.status === "approved" && (!b.approvalDate || !b.analystName || !b.approvedBy)) throw new HttpError(400, "APPROVED needs Shift4's approval date, the API Analyst's name and who approved it");
    const prev = (before.checklist ?? {}) as Record<string, any>;
    const checklist = Object.fromEntries(CHECKLIST.map(([k]) => [k, b.checklist[k] ? (prev[k]?.done ? prev[k] : { done: true, at: new Date().toISOString(), by: auth.user.displayName }) : { done: false }]));
    await db.update(s.shift4CertificationStatus).set({ ...b, checklist, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4CertificationStatus.id, before.id));
    await audit(auth, req, "shift4.certification_updated", { ...b }, { status: before.status, analystName: before.analystName, approvalDate: before.approvalDate });
    return { ok: true };
  });
  /** Import the API Analyst's official test script (never marked as passed by OnePMS). */
  app.post("/shift4/certification/script", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const { text } = z.object({ text: z.string().min(3).max(200_000) }).parse(req.body);
    let items;
    try { items = parseScript(text); } catch (e: any) { throw new HttpError(400, e.message); }
    let added = 0;
    for (const x of items) {
      const r = await db.insert(s.shift4CertificationTests).values({ propertyId: auth.propertyId, key: `script:${x.ref}`, section: x.section, label: x.description.slice(0, 200), source: "script", scriptRef: x.ref, description: x.description, requiresDevice: x.requiresDevice, createdBy: auth.user.id })
        .onConflictDoUpdate({ target: [s.shift4CertificationTests.propertyId, s.shift4CertificationTests.key], set: { section: x.section, label: x.description.slice(0, 200), description: x.description, requiresDevice: x.requiresDevice } }).returning({ id: s.shift4CertificationTests.id });
      added += r.length;
    }
    await audit(auth, req, "shift4.script_imported", { items: items.length });
    return { imported: added };
  });
  /** Record the result of an official script item (with evidence), as run with Shift4. */
  app.post("/shift4/certification/tests/:key/record", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const { key } = z.object({ key: z.string().regex(/^script:.{1,40}$/) }).parse(req.params);
    const b = z.object({ result: z.enum(["passed", "failed", "blocked"]), evidence: z.string().trim().min(3, "add the evidence (e.g. invoice number, screenshot reference)").max(2000) }).parse(req.body);
    const [t] = await db.select().from(s.shift4CertificationTests).where(and(eq(s.shift4CertificationTests.propertyId, auth.propertyId), eq(s.shift4CertificationTests.key, key)));
    if (!t) throw new HttpError(404, "Script item not found");
    const [run] = await db.insert(s.shift4CertificationRuns).values({ propertyId: auth.propertyId, testKey: key, mode: "manual", result: b.result, evidence: b.evidence, createdBy: auth.user.id }).returning();
    await audit(auth, req, "shift4.script_item_recorded", { key, result: b.result });
    return run;
  });

  /** Production: every requirement met + Owner + typed confirmation. */
  app.post("/shift4/activate-production", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const { confirm } = z.object({ confirm: z.string() }).parse(req.body);
    if (confirm !== CONFIRM_PRODUCTION) throw new HttpError(400, `Type ${CONFIRM_PRODUCTION} to confirm`);
    const r = await productionReadiness(db, ctx.secrets, auth.propertyId);
    if (!r.ready) throw new HttpError(409, `Production can't be switched on yet: ${r.reasons.join("; ")}`, { reasons: r.reasons });
    const conn = await ensureShift4Connection(db, auth.propertyId);
    await db.transaction(async (tx) => {
      await tx.update(s.shift4Connections).set({ environment: "production", productionEnabledAt: new Date(), productionEnabledBy: auth.user.id, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4Connections.id, conn.id));
      await tx.update(s.shift4CertificationStatus).set({ status: "production_enabled", updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4CertificationStatus.propertyId, auth.propertyId));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "shift4.production_enabled", subjectType: "integration", subjectId: "shift4", before: { environment: conn.environment }, after: { environment: "production" }, ipAddress: req.ip });
    });
    return { ok: true };
  });
  app.post("/shift4/deactivate-production", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const { reason } = z.object({ reason: z.string().trim().min(5, "say why").max(500) }).parse(req.body);
    const conn = await ensureShift4Connection(db, auth.propertyId);
    if (conn.environment !== "production") throw new HttpError(409, "Production isn't on");
    await db.transaction(async (tx) => {
      await tx.update(s.shift4Connections).set({ environment: "certification", productionEnabledAt: null, productionEnabledBy: null, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4Connections.id, conn.id));
      await tx.update(s.shift4CertificationStatus).set({ status: "approved", updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4CertificationStatus.propertyId, auth.propertyId));
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "shift4.production_disabled", subjectType: "integration", subjectId: "shift4", after: { environment: "certification", reason }, ipAddress: req.ip });
    });
    return { ok: true };
  });
};
