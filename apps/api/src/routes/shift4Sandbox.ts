/**
 * Integrations → Shift4 → Developer Sandbox (dev.shift4.com TEST keys).
 * Separate from the PMS certification routes in shift4.ts.
 *
 * - Keys: Owner only; stored encrypted (environment variables win); never returned.
 * - Webhook: POST /api/integrations/shift4/sandbox/webhooks/:token (public).
 *   Shift4 doesn't sign webhooks, so the event is fetched back from Shift4
 *   before anything changes; the URL token only filters noise and picks the hotel.
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { httpsTransport, type Transport } from "../integrations/shift4/client.js";
import { API_DOC, hashToken, newWebhookToken, SANDBOX_URL, TEST_CARD_KEYS, TEST_CARDS, TEST_CARDS_DOC } from "../integrations/shift4/sandbox/config.js";
import {
  captureCharge, chargeCustomer, clearSandboxData, createCustomer, createPayment, handleWebhook, listTransactions, listWebhookEvents, processEvent, propertyForWebhookToken,
  reconcile, refundCharge, SandboxError, sandboxKeys, saveKeys, testConnection, type SbxCtx,
} from "../integrations/shift4/sandbox/service.js";
import { runSandboxTest, SANDBOX_DISCLAIMER, SANDBOX_TEST_KEYS, SANDBOX_TESTS, TEST_CARD_NOTE } from "../integrations/shift4/sandbox/testCenter.js";
import { removeTestStays } from "../integrations/shift4/testStay.js";

const Id = z.object({ id: z.uuid() });
const RequestKey = z.string().min(8).max(100).regex(/^[A-Za-z0-9:_-]+$/);
const Card = z.enum(TEST_CARD_KEYS as [string, ...string[]]);
const Target = z.enum(["sandbox", "fake"]);
export const CLEAR_CONFIRM = "CLEAR SANDBOX";

export const shift4SandboxRoutes = (ctx: Ctx, transport: Transport = httpsTransport): FastifyPluginAsync => async (app) => {
  const { db, secrets } = ctx;
  const owner = (auth: AuthContext) => { if (auth.roleName !== "Owner") throw new HttpError(403, "Only the Owner can change Shift4 sandbox settings"); };
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, after: object) =>
    db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "integration", subjectId: "shift4_sandbox", after, ipAddress: req.ip }));
  const sbx = (auth: AuthContext, fake = false): SbxCtx => ({ db, secrets, propertyId: auth.propertyId, userId: auth.user.id, fake, transport });
  /** Runs a sandbox operation; the encrypted request (requestEnc) never leaves the server. */
  const wrap = async <T,>(f: () => Promise<T>): Promise<T> => {
    try {
      const r: any = await f();
      if (r?.txn) { const { requestEnc: _drop, ...txn } = r.txn; return { ...r, txn }; }
      return r;
    } catch (e) { if (e instanceof SandboxError) throw new HttpError(e.status, e.message); throw e; }
  };

  const hits = new Map<string, number[]>();
  const limit = (who: string, what: string, n: number) => {
    const now = Date.now();
    const k = `${who}:${what}`;
    const list = (hits.get(k) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= n) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
    list.push(now); hits.set(k, list);
  };

  // ================================================================ Status
  app.get("/shift4/sandbox", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const k = await sandboxKeys(db, secrets, auth.propertyId);
    const recent = await db.select({ status: s.shift4SandboxTransactions.status, n: s.shift4SandboxTransactions.id }).from(s.shift4SandboxTransactions)
      .where(and(eq(s.shift4SandboxTransactions.propertyId, auth.propertyId), eq(s.shift4SandboxTransactions.needsReconciliation, true)));
    return {
      environment: "TEST MODE", apiUrl: SANDBOX_URL, docs: { api: API_DOC, testCards: TEST_CARDS_DOC },
      secretKey: k.secret, publicKey: k.public, webhook: { ...k.webhook, path: "/api/integrations/shift4/sandbox/webhooks/…" },
      publicKeyNeededInBrowser: false,
      connected: !!k.secretKey && !!k.row.lastSuccessAt && (!k.row.lastErrorAt || k.row.lastSuccessAt >= k.row.lastErrorAt),
      lastSuccessAt: k.row.lastSuccessAt, lastWebhookAt: k.row.lastWebhookAt, lastError: k.row.lastError, lastErrorAt: k.row.lastErrorAt,
      problems: k.problems, needsReconciliation: recent.length,
      testCards: TEST_CARD_KEYS.map((key) => ({ key, label: TEST_CARDS[key].label, last4: TEST_CARDS[key].number.slice(-4) })), testCardNote: TEST_CARD_NOTE,
      disclaimer: SANDBOX_DISCLAIMER,
      can: { config: auth.permissions.has("shift4.config") && auth.roleName === "Owner", reconcile: auth.permissions.has("shift4.reconcile"), logs: auth.permissions.has("shift4.logs") },
    };
  });

  // ================================================================ Keys (Owner; typed once, never shown again)
  app.put("/shift4/sandbox/keys", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    limit(auth.user.id, "sbx-keys", 10);
    const b = z.object({ secretKey: z.string().trim().max(250).nullable().optional(), publicKey: z.string().trim().max(250).nullable().optional() }).strict().parse(req.body);
    await wrap(() => saveKeys(db, secrets, auth.propertyId, auth.user.id, { ...(b.secretKey !== undefined ? { secretKey: b.secretKey || null } : {}), ...(b.publicKey !== undefined ? { publicKey: b.publicKey || null } : {}) }));
    await audit(auth, req, "shift4_sandbox.keys_updated", { secretKey: b.secretKey === undefined ? "unchanged" : b.secretKey ? "replaced" : "removed", publicKey: b.publicKey === undefined ? "unchanged" : b.publicKey ? "replaced" : "removed" });
    const k = await sandboxKeys(db, secrets, auth.propertyId);
    return { secretKey: k.secret, publicKey: k.public };
  });

  // ================================================================ Webhook URL (shown once)
  app.post("/shift4/sandbox/webhook-url", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    limit(auth.user.id, "sbx-webhook-url", 5);
    const token = newWebhookToken();
    await sandboxKeys(db, secrets, auth.propertyId);
    await db.update(s.shift4SandboxSettings).set({ webhookTokenHash: hashToken(token), webhookTokenHint: `…${token.slice(-4)}`, webhookTokenAt: new Date(), updatedBy: auth.user.id, updatedAt: new Date() })
      .where(eq(s.shift4SandboxSettings.propertyId, auth.propertyId));
    await audit(auth, req, "shift4_sandbox.webhook_url_created", { hint: `…${token.slice(-4)}` });
    const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "your-onepms-address");
    return { url: `https://${host}/api/integrations/shift4/sandbox/webhooks/${token}`, shownOnce: true };
  });
  app.post("/shift4/sandbox/webhook-url/remove", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    await db.update(s.shift4SandboxSettings).set({ webhookTokenHash: null, webhookTokenHint: null, webhookTokenAt: null, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.shift4SandboxSettings.propertyId, auth.propertyId));
    await audit(auth, req, "shift4_sandbox.webhook_url_removed", {});
    return { ok: true };
  });

  // ================================================================ Connection + payments
  app.post("/shift4/sandbox/test-connection", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-test", 10);
    return wrap(() => testConnection(sbx(auth)));
  });

  const Links = { reservationId: z.uuid().nullable().optional() };
  app.post("/shift4/sandbox/payments", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-pay", 20);
    const b = z.object({ operation: z.enum(["authorization", "sale"]), amountCents: z.number().int().min(50).max(100_000), card: Card, requestKey: RequestKey, ...Links }).parse(req.body);
    let links = {};
    if (b.reservationId) {
      const [r] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, b.reservationId), eq(s.reservations.propertyId, auth.propertyId)));
      if (!r) throw new HttpError(404, "Reservation not found");
      if (!r.isTest) throw new HttpError(409, "Sandbox payments can only be linked to TEST reservations");
      const [f] = await db.select().from(s.folios).where(eq(s.folios.reservationId, r.id)).limit(1);
      links = { reservationId: r.id, folioId: f?.id ?? null, guestId: r.primaryGuestId };
    }
    const r = await wrap(() => createPayment(sbx(auth), { operation: b.operation, amountCents: b.amountCents, card: b.card as any, requestKey: b.requestKey, ...links }));
    await audit(auth, req, `shift4_sandbox.${b.operation}`, { amountCents: b.amountCents, status: r.txn.status, id: r.txn.id, duplicate: r.duplicate });
    return r;
  });
  app.post("/shift4/sandbox/customers", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-pay", 20);
    const b = z.object({ card: Card, email: z.email().max(200).optional(), requestKey: RequestKey }).parse(req.body);
    const r = await wrap(() => createCustomer(sbx(auth), { card: b.card as any, email: b.email ?? `sandbox+${Date.now()}@example.com`, requestKey: b.requestKey }));
    await audit(auth, req, "shift4_sandbox.customer_created", { id: r.txn.id, status: r.txn.status });
    return r;
  });
  app.post("/shift4/sandbox/customers/:id/charge", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-pay", 20);
    const { id } = Id.parse(req.params);
    const b = z.object({ amountCents: z.number().int().min(50).max(100_000), requestKey: RequestKey }).parse(req.body);
    const r = await wrap(() => chargeCustomer(sbx(auth), id, b));
    await audit(auth, req, "shift4_sandbox.card_on_file_charge", { id: r.txn.id, amountCents: b.amountCents, status: r.txn.status });
    return r;
  });
  app.post("/shift4/sandbox/transactions/:id/capture", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ requestKey: RequestKey }).parse(req.body);
    const r = await wrap(() => captureCharge(sbx(auth), id, b.requestKey));
    await audit(auth, req, "shift4_sandbox.capture", { parent: id, id: r.txn.id, status: r.txn.status });
    return r;
  });
  app.post("/shift4/sandbox/transactions/:id/refund", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({ amountCents: z.number().int().min(1).max(100_000), requestKey: RequestKey }).parse(req.body);
    const r = await wrap(() => refundCharge(sbx(auth), id, b.amountCents, b.requestKey));
    await audit(auth, req, "shift4_sandbox.refund", { parent: id, id: r.txn.id, amountCents: b.amountCents, status: r.txn.status });
    return r;
  });
  /** Retrieve from Shift4 (lost answer / lost webhook / refresh). */
  app.post("/shift4/sandbox/transactions/:id/check", { preHandler: can("shift4.reconcile") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-check", 30);
    const { id } = Id.parse(req.params);
    const [t] = await db.select({ fake: s.shift4SandboxTransactions.fake }).from(s.shift4SandboxTransactions).where(and(eq(s.shift4SandboxTransactions.id, id), eq(s.shift4SandboxTransactions.propertyId, auth.propertyId)));
    if (!t) throw new HttpError(404, "Sandbox transaction not found");
    const r = await wrap(() => reconcile(sbx(auth, t.fake), id));
    await audit(auth, req, "shift4_sandbox.checked", { id, status: r.txn.status, message: r.message });
    return r;
  });

  app.get("/shift4/sandbox/transactions", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ fake: z.enum(["0", "1", "all"]).default("all") }).parse(req.query);
    const list = await listTransactions(db, auth.propertyId, q.fake === "all" ? {} : { fake: q.fake === "1" });
    const resIds = [...new Set(list.map((t) => t.reservationId).filter(Boolean))] as string[];
    const res = resIds.length ? await db.select({ id: s.reservations.id, c: s.reservations.confirmationNumber }).from(s.reservations).where(inArray(s.reservations.id, resIds)) : [];
    // requestEnc (encrypted request) never leaves the server.
    return list.map(({ requestEnc: _drop, ...t }) => ({ ...t, confirmationNumber: res.find((r) => r.id === t.reservationId)?.c ?? null }));
  });

  // ================================================================ Webhook events
  app.get("/shift4/sandbox/webhooks", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    return (await listWebhookEvents(db, auth.propertyId)).map((r) => ({ ...r.e, confirmationNumber: r.confirmationNumber, folioNumber: r.folioNumber, txnOperation: r.txnOperation, txnAmount: r.txnAmount }));
  });
  app.post("/shift4/sandbox/webhooks/:id/process", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [ev] = await db.select().from(s.shift4SandboxWebhookEvents).where(and(eq(s.shift4SandboxWebhookEvents.id, id), eq(s.shift4SandboxWebhookEvents.propertyId, auth.propertyId)));
    if (!ev) throw new HttpError(404, "Event not found");
    if (ev.status !== "failed") throw new HttpError(409, `Already ${ev.status}; not processed again`);
    return processEvent(sbx(auth, ev.fake), ev);
  });

  /** Public webhook. Request logging is lowered for this route so the URL token never lands in the server log. */
  app.post("/integrations/shift4/sandbox/webhooks/:token", { logLevel: "warn", bodyLimit: 64 * 1024 }, async (req, reply) => {
    limit(req.ip, "sbx-webhook", 120);
    const { token } = z.object({ token: z.string().max(200) }).parse(req.params);
    const propertyId = await propertyForWebhookToken(db, token);
    if (!propertyId) return reply.status(404).send({ error: "Not found" });
    const out = await handleWebhook({ db, secrets, propertyId, userId: null, fake: false, transport, system: "Shift4 webhook" }, req.body, req.ip);
    return reply.status(out.httpStatus).send({ received: true, status: out.status });
  });

  // ================================================================ Clear test data
  app.post("/shift4/sandbox/clear", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    owner(auth);
    const b = z.object({ confirm: z.string() }).parse(req.body);
    if (b.confirm.trim().toUpperCase() !== CLEAR_CONFIRM) throw new HttpError(400, `Type ${CLEAR_CONFIRM} to confirm`);
    const r = await clearSandboxData(db, auth.propertyId);
    const stays = await removeTestStays(db, auth.propertyId);
    await audit(auth, req, "shift4_sandbox.cleared", { ...r, testStays: stays });
    return { ...r, testStays: stays };
  });

  // ================================================================ Test Center
  app.get("/shift4/sandbox/tests", { preHandler: can("shift4.view") }, async (req) => {
    const auth = requireAuth(req);
    const runs = await db.select().from(s.shift4CertificationRuns).where(and(eq(s.shift4CertificationRuns.propertyId, auth.propertyId), inArray(s.shift4CertificationRuns.mode, ["sandbox", "sandbox_fake"])))
      .orderBy(desc(s.shift4CertificationRuns.createdAt)).limit(2000);
    const latest = (key: string, mode: string) => { const r = runs.find((x) => x.testKey === key && x.mode === mode); return r ? { result: r.result, at: r.createdAt, id: r.id, durationMs: r.durationMs } : { result: "not_run", at: null, id: null, durationMs: null }; };
    return {
      disclaimer: SANDBOX_DISCLAIMER, testCardNote: TEST_CARD_NOTE, testCardsDoc: TEST_CARDS_DOC,
      results: SANDBOX_TESTS.map((t) => ({ key: t.key, section: t.section, label: t.label, sandbox: t.sandbox === true ? null : t.sandbox, fake: t.fake === true ? null : t.fake, real: latest(t.key, "sandbox"), fakeRun: latest(t.key, "sandbox_fake") })),
    };
  });
  app.post("/shift4/sandbox/tests/:key/run", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-tests", 40);
    const { key } = z.object({ key: z.enum(SANDBOX_TEST_KEYS as [string, ...string[]]) }).parse(req.params);
    const { target } = z.object({ target: Target }).parse(req.body);
    return runSandboxTest({ db, secrets, propertyId: auth.propertyId, userId: auth.user.id, key, target, transport });
  });
  app.post("/shift4/sandbox/tests/run-all", { preHandler: can("shift4.config") }, async (req) => {
    const auth = requireAuth(req);
    limit(auth.user.id, "sbx-run-all", 3);
    const { target } = z.object({ target: Target }).parse(req.body);
    const out = { passed: 0, failed: 0, blocked: 0 };
    for (const t of SANDBOX_TESTS) {
      const r = await runSandboxTest({ db, secrets, propertyId: auth.propertyId, userId: auth.user.id, key: t.key, target, transport });
      out[r.result as keyof typeof out]++;
    }
    await audit(auth, req, "shift4_sandbox.tests_run", { target, ...out });
    return out;
  });
};
