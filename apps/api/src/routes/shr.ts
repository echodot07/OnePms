/**
 * Administration → Integrations → SHR Windsurfer (Generic HTNG).
 *
 *   POST /integrations/shr/htng        SHR → OnePMS SOAP endpoint (WS-Security, no session)
 *   /integrations/shr…                  connection, mappings, activity, errors, tests, certification
 *   /mock/shr/…                         Mock Test Center buttons (MOCK mode only)
 *
 * Permissions: integration.view (status, activity, errors), integration.retry
 * (retry / ignore), integration.logs (XML), integration.config (settings,
 * mappings, tests), integration.credentials (passwords). Production
 * activation: the Owner role only.
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { addDays } from "../domain/dates.js";
import { queueCrs } from "../domain/channels.js";
import { businessDate } from "./auth.js";
import {
  ENVIRONMENTS, MOCK_ENDPOINT, ProductionBlocked, ensureConnection, hostOf, logSecurityEvent, outboundCredentials, productionHosts, publicConnection, type Connection, type Environment,
} from "../integrations/shr/config.js";
import { AUTH_MODES, createShrSecurityHeader } from "../integrations/shr/security.js";
import { buildSoapEnvelope, buildSoapFault, generateMessageId, maskObject, maskXml, MAX_XML_BYTES, otaTimestamp, OTA_VERSION, parseSoapResponse } from "../integrations/shr/xml.js";
import { handleShrInbound, reprocessInbound } from "../integrations/shr/inbound.js";
import { processOutbound } from "../integrations/shr/queue.js";
import { httpTransport, sendSoap, TransportError } from "../integrations/shr/soapClient.js";
import { mockInbox, mockTransport, mockShrReceive } from "../integrations/shr/mockShr.js";
import { LOOKUP_LIST, MAPPING_TYPES, validateMappings } from "../integrations/shr/mappings.js";
import { shrHealth } from "../integrations/shr/health.js";
import { certificationSummary, productionReadiness } from "../integrations/shr/certification.js";
import { CERTIFICATION, TESTS, TEST_KEYS, createSuggestedMappings, deleteMockData, ensureMockCredentials, mockDataCount, resetShr, runAll, runTest, type TestKey } from "../integrations/shr/testCenter.js";
import { HORIZON_DAYS } from "../integrations/shr/ari.js";

const INBOUND_PATH = "/api/integrations/shr/htng";
const Id = z.object({ id: z.uuid() });

/** Inbound rate limit per IP (the app has no shared limiter; this one is in memory). */
const hits = new Map<string, { n: number; until: number }>();
function limited(ip: string, max = 300) {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || h.until < now) { hits.set(ip, { n: 1, until: now + 60_000 }); return false; }
  return ++h.n > max;
}

export const shrRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const deps = { db, secrets: ctx.secrets };

  // SOAP bodies arrive as XML text (only in this plugin; everything else stays JSON-only).
  app.addContentTypeParser(["text/xml", "application/xml", "application/soap+xml"], { parseAs: "string", bodyLimit: MAX_XML_BYTES }, (_req, body, done) => done(null, body));

  const conn = (auth: AuthContext) => ensureConnection(db, auth.propertyId);
  const isOwner = (auth: AuthContext) => auth.roleName === "Owner";
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, after: unknown, before?: unknown) =>
    writeAudit(db, { propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "integration", subjectId: "shr_htng", before, after, ipAddress: req.ip });
  const inboundUrl = (req: FastifyRequest) => `${process.env.PUBLIC_URL ?? `${req.protocol}://${req.headers.host ?? "localhost"}`}${INBOUND_PATH}`;
  const send = async (xml: string, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method: "POST", url: INBOUND_PATH, headers: { "content-type": "text/xml; charset=utf-8", ...headers }, payload: xml });
    return { status: r.statusCode, body: r.body };
  };
  const today = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };

  // ================================================================ SHR → OnePMS (SOAP)
  app.post("/integrations/shr/htng", async (req, reply) => {
    if (limited(req.ip)) return reply.code(429).type("text/xml; charset=utf-8").send(buildSoapFault("soap:Server", "Too many requests; slow down"));
    const xml = typeof req.body === "string" ? req.body : "";
    const r = await handleShrInbound(deps, { xml, ip: req.ip, authorization: req.headers.authorization });
    return reply.code(r.status).type("text/xml; charset=utf-8").send(r.xml);
  });

  /** Opening the address in a browser: SHR itself only ever POSTs SOAP here. */
  app.get("/integrations/shr/htng", async () => ({
    ok: true, endpoint: "OnePMS SHR Generic HTNG inbound endpoint",
    message: "This address is working. SHR sends reservations here as SOAP XML with HTTP POST; opening it in a browser only shows this note.",
  }));

  // ================================================================ Connection
  app.get("/integrations/shr", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    const c = await conn(auth);
    return {
      connection: publicConnection(c), health: await shrHealth(db, c), environments: ENVIRONMENTS, authModes: AUTH_MODES,
      inboundEndpoint: inboundUrl(req), mockEndpoint: MOCK_ENDPOINT, mockData: await mockDataCount(db, auth.propertyId),
      can: { configure: auth.permissions.has("integration.config"), credentials: auth.permissions.has("integration.credentials"), logs: auth.permissions.has("integration.logs"), retry: auth.permissions.has("integration.retry"), owner: isOwner(auth) },
    };
  });

  const SaveBody = z.object({
    enabled: z.boolean(),
    environment: z.enum(ENVIRONMENTS),
    hotelCode: z.string().trim().min(1, "enter the SHR hotel code").max(20),
    chainCode: z.string().trim().max(20).nullable().optional(),
    remotePropertyId: z.string().trim().max(40).nullable().optional(),
    username: z.string().trim().max(120).nullable().optional(),
    password: z.string().max(300).optional(),
    endpoint: z.union([z.url(), z.literal("")]).nullable().optional(),
    inboundUsername: z.string().trim().max(120).nullable().optional(),
    inboundPassword: z.string().max(300).optional(),
    authMode: z.enum(AUTH_MODES),
    timeoutMs: z.number().int().min(1000).max(120_000),
    allowedIps: z.array(z.string().trim().regex(/^[0-9a-fA-F:.]{3,45}$/, "an IP address")).max(20),
  });

  app.put("/integrations/shr", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const b = SaveBody.parse(req.body);
    const c = await conn(auth);
    if ((b.password || b.inboundPassword) && !auth.permissions.has("integration.credentials")) throw new HttpError(403, "Only the owner (or a role given SHR passwords) can enter SHR passwords");
    if (b.environment === "production" && c.environment !== "production") throw new HttpError(400, "Production is switched on with Activate production (Certification tab), not with Save.");
    if (c.environment === "production" && !isOwner(auth)) throw new HttpError(403, "Only the Owner can change the interface while it's in production");
    const endpoint = b.endpoint || null;
    if (endpoint && (b.environment === "uat" || b.environment === "production") && !endpoint.startsWith("https://")) throw new HttpError(400, "The SHR endpoint must start with https://");
    // Easy mistake: pasting OnePMS's own inbound address (where SHR sends to us) into SHR's endpoint.
    if (endpoint && (endpoint.includes(INBOUND_PATH) || endpoint.includes("/mock/shr/") || hostOf(endpoint) === hostOf(inboundUrl(req)))) {
      throw new HttpError(400, "That's OnePMS's own address (where SHR sends reservations to us). The Endpoint must be SHR's address, which SHR gives you.");
    }
    if (endpoint && b.environment === "uat" && productionHosts(c).includes(hostOf(endpoint))) {
      await logSecurityEvent(db, auth.propertyId, "uat_production_host_refused", { host: hostOf(endpoint), by: auth.user.id });
      throw new HttpError(400, "That's a production SHR host. UAT must use SHR's test endpoint.");
    }
    const before = publicConnection(c);
    const [row] = await db.update(s.integrationConnections).set({
      enabled: b.enabled, environment: b.environment, hotelCode: b.hotelCode, chainCode: b.chainCode ?? null, remotePropertyId: b.remotePropertyId ?? null,
      username: b.username ?? null, endpoint, inboundUsername: b.inboundUsername ?? null, authMode: b.authMode, timeoutMs: b.timeoutMs, allowedIps: b.allowedIps,
      ...(b.password ? { passwordEnc: ctx.secrets.seal(b.password) } : {}),
      ...(b.inboundPassword ? { inboundPasswordEnc: ctx.secrets.seal(b.inboundPassword) } : {}),
      consecutiveFailures: b.environment !== c.environment ? 0 : c.consecutiveFailures,
      // A new environment starts clean: mock successes never make UAT look connected.
      ...(b.environment !== c.environment ? { lastSuccessAt: null, lastInboundAt: null, lastReservationAt: null, lastAriAt: null, lastError: null, lastErrorAt: null } : {}),
      updatedBy: auth.user.id, updatedAt: new Date(),
    }).where(eq(s.integrationConnections.id, c.id)).returning();
    let after = publicConnection(row!);
    if (b.environment === "mock" && b.enabled) after = publicConnection(await ensureMockCredentials(db, row!, ctx.secrets));
    // Passwords are never written to the change history; only that they changed.
    await audit(auth, req, "integration.shr_settings_updated", { ...after, passwordChanged: !!b.password, inboundPasswordChanged: !!b.inboundPassword }, before);
    if (b.environment !== c.environment) await audit(auth, req, "integration.shr_environment_changed", { from: c.environment, to: b.environment });
    return { connection: after };
  });

  app.post("/integrations/shr/test-connection", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const c = await conn(auth);
    const env = c.environment as Environment;
    if (!c.enabled || env === "disabled") return { ok: false, message: "The interface is switched off." };
    if (env === "shadow") return { ok: true, message: "SHADOW mode doesn't send to SHR. Settings look complete." + (c.hotelCode ? "" : " Hotel code is missing.") };
    const url = env === "mock" ? MOCK_ENDPOINT : c.endpoint ?? "";
    const creds = env === "mock" ? { mode: "wsse_text" as const, username: "onepms-mock", password: "mock-only" } : outboundCredentials(c, ctx.secrets);
    if (env !== "mock" && (!creds.username || !creds.password || !url)) return { ok: false, message: "Enter the endpoint, username and password first." };
    const sec = createShrSecurityHeader(creds);
    const messageId = generateMessageId();
    // TODO(SHR-DOCS): verify SHR answers OTA_PingRQ; otherwise use SHR's documented connectivity check.
    const xml = buildSoapEnvelope({ messageId, action: "OTA_PingRQ", to: url, ...(sec.soap ? { security: sec.soap } : {}), body: { OTA_PingRQ: { "@_Version": OTA_VERSION, "@_TimeStamp": otaTimestamp(), "@_EchoToken": messageId, EchoData: "OnePMS connection test" } } });
    let result: { ok: boolean; message: string; httpStatus: number | null; durationMs: number | null; response: string | null };
    try {
      const r = await sendSoap(env, { url, xml, soapAction: "OTA_PingRQ", headers: sec.http, timeoutMs: c.timeoutMs }, env === "mock" ? mockTransport : httpTransport, productionHosts(c));
      let ok = r.status === 200, message = `HTTP ${r.status} in ${r.durationMs} ms`;
      try { const p = parseSoapResponse(r.body); if (p.fault) { ok = false; message = `SOAP fault ${p.fault.code}: ${p.fault.reason}`; } else if (p.result && !p.result.success) { ok = false; message = p.result.errors.map((e) => e.text).join("; ") || message; } } catch { ok = false; message = `HTTP ${r.status}: the answer wasn't SOAP`; }
      result = { ok, message: ok ? `Connected (${message})` : message, httpStatus: r.status, durationMs: r.durationMs, response: maskXml(r.body.slice(0, 20_000)) };
    } catch (e: any) {
      if (e instanceof ProductionBlocked) await logSecurityEvent(db, auth.propertyId, "outbound_blocked", { environment: env, reason: e.message, by: auth.user.id });
      result = { ok: false, message: e?.message ?? String(e), httpStatus: null, durationMs: e instanceof TransportError ? e.durationMs : null, response: null };
    }
    await db.insert(s.crsMessages).values({
      propertyId: auth.propertyId, direction: "outbound", messageType: "ping", operation: "ping", externalMessageId: messageId, status: result.ok ? "succeeded" : "dead_letter",
      payload: {}, requestXml: maskXml(xml), responseXml: result.response, httpStatus: result.httpStatus, lastError: result.ok ? null : result.message, mode: env, integrationId: c.id,
      isTest: env === "mock", attemptCount: 1, processedAt: new Date(),
    });
    await db.update(s.integrationConnections).set(result.ok ? { lastSuccessAt: new Date(), consecutiveFailures: 0 } : { lastError: result.message, lastErrorAt: new Date() }).where(eq(s.integrationConnections.id, c.id));
    return result;
  });

  app.get("/integrations/shr/health", { preHandler: can("integration.view") }, async (req) => shrHealth(db, await conn(requireAuth(req))));

  // ================================================================ Mappings
  app.get("/integrations/shr/mappings", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    const pid = auth.propertyId;
    const [mappings, roomTypes, ratePlans, lists] = await Promise.all([
      db.select().from(s.crsMappings).where(and(eq(s.crsMappings.propertyId, pid), eq(s.crsMappings.crs, "shr"))).orderBy(s.crsMappings.mappingType, s.crsMappings.localCode),
      db.select({ id: s.roomTypes.id, code: s.roomTypes.code, name: s.roomTypes.name, isActive: s.roomTypes.isActive }).from(s.roomTypes).where(eq(s.roomTypes.propertyId, pid)).orderBy(s.roomTypes.sortOrder),
      db.select({ id: s.ratePlans.id, code: s.ratePlans.code, name: s.ratePlans.name, isActive: s.ratePlans.isActive }).from(s.ratePlans).where(eq(s.ratePlans.propertyId, pid)).orderBy(s.ratePlans.sortOrder),
      db.select({ list: s.lookupValues.list, code: s.lookupValues.code, label: s.lookupValues.label }).from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, pid), inArray(s.lookupValues.list, Object.values(LOOKUP_LIST)))),
    ]);
    return { mappings, roomTypes, ratePlans, lists, validation: await validateMappings(db, pid) };
  });

  const MapBody = z.object({
    mappingType: z.enum(MAPPING_TYPES),
    localId: z.uuid().nullable().optional(),
    localCode: z.string().trim().max(20).optional(),
    remoteCode: z.string().trim().min(1, "enter the SHR code").max(40),
    scope: z.string().trim().max(20).default(""),
    currency: z.string().trim().length(3).toUpperCase().nullable().optional(),
    sendAri: z.boolean().default(true),
    isActive: z.boolean().default(true),
  });

  /** Resolves the OnePMS side by id (room types, rates) or list code (sources, markets, guarantees). */
  async function localSide(propertyId: string, b: { mappingType: string; localId?: string | null | undefined; localCode?: string | undefined; scope: string }) {
    if (b.mappingType === "room_type" || b.mappingType === "rate_plan") {
      if (!b.localId) throw new HttpError(400, "Pick the OnePMS " + (b.mappingType === "room_type" ? "room type" : "rate plan"));
      const table = b.mappingType === "room_type" ? s.roomTypes : s.ratePlans;
      const [row] = await db.select({ id: table.id, code: table.code }).from(table).where(and(eq(table.id, b.localId), eq(table.propertyId, propertyId)));
      if (!row) throw new HttpError(400, "That OnePMS record wasn't found");
      if (b.scope) {
        const [t] = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, propertyId), eq(s.roomTypes.code, b.scope)));
        if (!t) throw new HttpError(400, `Room type ${b.scope} doesn't exist`);
      }
      return { localId: row.id, localCode: row.code };
    }
    const list = LOOKUP_LIST[b.mappingType as keyof typeof LOOKUP_LIST];
    const [v] = await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), eq(s.lookupValues.list, list), eq(s.lookupValues.code, b.localCode ?? "")));
    if (!v) throw new HttpError(400, `"${b.localCode ?? ""}" isn't in the ${list.replace("_", " ")} list (Administration → Reservation lists)`);
    return { localId: null, localCode: v.code };
  }

  app.post("/integrations/shr/mappings", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const b = MapBody.parse(req.body);
    const local = await localSide(auth.propertyId, b);
    const [row] = await db.insert(s.crsMappings).values({
      propertyId: auth.propertyId, crs: "shr", mappingType: b.mappingType, ...local, remoteCode: b.remoteCode, scope: b.mappingType === "rate_plan" ? b.scope : "",
      currency: b.mappingType === "rate_plan" ? b.currency ?? "USD" : null, sendAri: b.sendAri, isActive: b.isActive, updatedBy: auth.user.id,
    }).returning();
    await audit(auth, req, "integration.mapping_created", row);
    return row;
  });

  app.patch("/integrations/shr/mappings/:id", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = MapBody.partial().omit({ mappingType: true }).parse(req.body);
    const [before] = await db.select().from(s.crsMappings).where(and(eq(s.crsMappings.id, id), eq(s.crsMappings.propertyId, auth.propertyId)));
    if (!before) throw new HttpError(404, "Mapping not found");
    const local = b.localId !== undefined || b.localCode !== undefined
      ? await localSide(auth.propertyId, { mappingType: before.mappingType, localId: b.localId ?? before.localId, localCode: b.localCode ?? before.localCode, scope: b.scope ?? before.scope }) : {};
    const [row] = await db.update(s.crsMappings).set({
      ...local, ...(b.remoteCode !== undefined ? { remoteCode: b.remoteCode } : {}), ...(b.scope !== undefined && before.mappingType === "rate_plan" ? { scope: b.scope } : {}),
      ...(b.currency !== undefined ? { currency: b.currency } : {}), ...(b.sendAri !== undefined ? { sendAri: b.sendAri } : {}), ...(b.isActive !== undefined ? { isActive: b.isActive } : {}),
      updatedBy: auth.user.id, updatedAt: new Date(),
    }).where(eq(s.crsMappings.id, id)).returning();
    await audit(auth, req, b.isActive === false ? "integration.mapping_disabled" : "integration.mapping_updated", row, before);
    return row;
  });

  app.post("/integrations/shr/mappings/validate", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    const v = await validateMappings(db, auth.propertyId);
    await db.update(s.crsMappings).set({ verifiedAt: new Date() }).where(and(eq(s.crsMappings.propertyId, auth.propertyId), inArray(s.crsMappings.id, v.rows.filter((r) => r.status === "ok").map((r) => r.id).concat("00000000-0000-0000-0000-000000000000"))));
    return v;
  });

  app.post("/integrations/shr/mappings/suggest", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const r = await createSuggestedMappings(db, auth.propertyId, auth.user.id);
    await audit(auth, req, "integration.mappings_suggested", r);
    return r;
  });

  // ================================================================ Activity
  app.get("/integrations/shr/messages", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({
      direction: z.enum(["inbound", "outbound"]).optional(), status: z.string().max(30).optional(), q: z.string().trim().max(80).optional(),
      test: z.enum(["only", "hide"]).optional(), limit: z.coerce.number().int().min(1).max(500).default(200),
    }).parse(req.query);
    const m = s.crsMessages;
    const c = await conn(auth);
    const since = (from: Date | null) => (from ? gte(m.createdAt, from) : undefined);
    const rows = await db.select({
      id: m.id, createdAt: m.createdAt, processedAt: m.processedAt, direction: m.direction, messageType: m.messageType, operation: m.operation, status: m.status,
      messageId: m.externalMessageId, externalReservationId: m.externalReservationId, crsConfirmation: m.crsConfirmation, httpStatus: m.httpStatus,
      retryCount: m.attemptCount, lastError: m.lastError, mode: m.mode, isTest: m.isTest, nextAttemptAt: m.nextAttemptAt,
      reservationId: m.reservationId, confirmationNumber: s.reservations.confirmationNumber,
    }).from(m).leftJoin(s.reservations, eq(s.reservations.id, m.reservationId))
      .where(and(
        eq(m.propertyId, auth.propertyId), eq(m.crs, "shr"), since(c.historyFrom),
        q.direction ? eq(m.direction, q.direction) : undefined,
        q.status ? eq(m.status, q.status as any) : undefined,
        q.test === "only" ? eq(m.isTest, true) : q.test === "hide" ? eq(m.isTest, false) : undefined,
        q.q ? sql`(${m.externalMessageId} ilike ${`%${q.q}%`} or ${m.externalReservationId} ilike ${`%${q.q}%`} or ${m.crsConfirmation} ilike ${`%${q.q}%`} or ${s.reservations.confirmationNumber} ilike ${`%${q.q}%`})` : undefined,
      )).orderBy(desc(m.createdAt)).limit(q.limit);
    const [counts] = await db.select({
      queued: sql<number>`count(*) filter (where ${m.status} in ('queued','failed_retrying') and ${m.direction} = 'outbound')::int`,
      dead: sql<number>`count(*) filter (where ${m.status} = 'dead_letter')::int`,
    }).from(m).where(and(eq(m.propertyId, auth.propertyId), eq(m.crs, "shr"), since(c.historyFrom), q.test === "only" ? eq(m.isTest, true) : q.test === "hide" ? eq(m.isTest, false) : undefined));
    return { rows, counts };
  });

  app.get("/integrations/shr/messages/:id", { preHandler: can("integration.logs") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [m] = await db.select().from(s.crsMessages).where(and(eq(s.crsMessages.id, id), eq(s.crsMessages.propertyId, auth.propertyId)));
    if (!m) throw new HttpError(404, "Message not found");
    const attempts = await db.select().from(s.crsDeliveryAttempts).where(eq(s.crsDeliveryAttempts.crsMessageId, id)).orderBy(s.crsDeliveryAttempts.createdAt);
    const errors = await db.select().from(s.crsDeadLetters).where(eq(s.crsDeadLetters.crsMessageId, id));
    const [res] = m.reservationId ? await db.select({ confirmationNumber: s.reservations.confirmationNumber, isTest: s.reservations.isTest }).from(s.reservations).where(eq(s.reservations.id, m.reservationId)) : [];
    return {
      ...m, requestXml: m.requestXml ? maskXml(m.requestXml) : null, responseXml: m.responseXml ? maskXml(m.responseXml) : null,
      payload: maskObject(m.payload), mappingResult: maskObject(m.mappingResult), dbResult: maskObject(m.dbResult),
      attempts: attempts.map((a) => ({ ...a, requestBody: a.requestBody ? maskXml(a.requestBody) : null, responseBody: a.responseBody ? maskXml(a.responseBody) : null })),
      errors, reservation: res ?? null,
    };
  });

  /** Retry one message: outbound → back in the queue (fresh retry cycle); inbound → processed again from the stored XML. */
  async function retryMessage(auth: AuthContext, req: FastifyRequest, id: string) {
    const [m] = await db.select().from(s.crsMessages).where(and(eq(s.crsMessages.id, id), eq(s.crsMessages.propertyId, auth.propertyId)));
    if (!m) throw new HttpError(404, "Message not found");
    let result: unknown;
    if (m.direction === "outbound") {
      if (m.status === "succeeded" || m.status === "processing") throw new HttpError(409, `This message is ${m.status}`);
      await db.update(s.crsMessages).set({ status: "queued", nextAttemptAt: null, attemptCount: 0, updatedAt: new Date() }).where(eq(s.crsMessages.id, id));
      result = await processOutbound(deps, { propertyId: auth.propertyId, ids: [id] });
    } else {
      result = await reprocessInbound(deps, id);
    }
    const [after] = await db.select().from(s.crsMessages).where(eq(s.crsMessages.id, id));
    if (after?.status === "succeeded") {
      await db.update(s.crsDeadLetters).set({ resolvedAt: new Date(), resolvedBy: auth.user.id, resolution: "reprocessed" }).where(and(eq(s.crsDeadLetters.crsMessageId, id), isNull(s.crsDeadLetters.resolvedAt)));
    }
    await audit(auth, req, "integration.message_retried", { messageId: m.externalMessageId, direction: m.direction, status: after?.status });
    return { status: after?.status ?? null, lastError: after?.lastError ?? null, result: m.direction === "inbound" ? { httpStatus: (result as any)?.status } : result };
  }

  app.post("/integrations/shr/messages/:id/retry", { preHandler: can("integration.retry") }, async (req) => retryMessage(requireAuth(req), req, Id.parse(req.params).id));

  app.post("/integrations/shr/queue/process", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    return { results: await processOutbound(deps, { propertyId: auth.propertyId, limit: 100 }) };
  });

  /** Full resync (e.g. at go-live): current inventory, rates and restrictions for the next 365 days. */
  app.post("/integrations/shr/resync", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const bd = await today(auth.propertyId);
    const to = addDays(bd, HORIZON_DAYS);
    const types = await db.select({ id: s.roomTypes.id }).from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, auth.propertyId), eq(s.roomTypes.isActive, true)));
    const plans = await db.select({ id: s.ratePlans.id, code: s.ratePlans.code }).from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, auth.propertyId), eq(s.ratePlans.isActive, true)));
    await db.transaction(async (tx) => {
      for (const t of types) await queueCrs(tx, auth.propertyId, "ari_avail", { roomTypeId: t.id, from: bd, to, reasons: ["full resync"] });
      for (const p of plans) await queueCrs(tx, auth.propertyId, "ari_rate", { ratePlanId: p.id, ratePlan: p.code, from: bd, to: addDays(to, -1) });
      await queueCrs(tx, auth.propertyId, "ari_restriction", { roomTypeIds: types.map((t) => t.id), ratePlanId: null, from: bd, to: addDays(to, -1) });
    });
    await audit(auth, req, "integration.shr_full_resync", { from: bd, to });
    return { queued: types.length + plans.length + 1 };
  });

  // ================================================================ Mapping errors
  app.get("/integrations/shr/errors", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    const q = z.object({ show: z.enum(["open", "all"]).default("open"), tests: z.enum(["0", "1"]).default("0") }).parse(req.query);
    const rows = await db.select({
      id: s.crsDeadLetters.id, reason: s.crsDeadLetters.reason, remoteCode: s.crsDeadLetters.remoteCode, detail: s.crsDeadLetters.detail,
      externalReservationId: s.crsDeadLetters.externalReservationId, createdAt: s.crsDeadLetters.createdAt, resolvedAt: s.crsDeadLetters.resolvedAt,
      resolution: s.crsDeadLetters.resolution, resolutionNote: s.crsDeadLetters.resolutionNote,
      messageRowId: s.crsMessages.id, messageId: s.crsMessages.externalMessageId, direction: s.crsMessages.direction, operation: s.crsMessages.operation,
      messageStatus: s.crsMessages.status, isTest: s.crsMessages.isTest, confirmationNumber: s.reservations.confirmationNumber,
      requestXml: s.crsMessages.requestXml,
    }).from(s.crsDeadLetters).innerJoin(s.crsMessages, eq(s.crsMessages.id, s.crsDeadLetters.crsMessageId)).leftJoin(s.reservations, eq(s.reservations.id, s.crsMessages.reservationId))
      .where(and(eq(s.crsDeadLetters.propertyId, auth.propertyId), q.show === "open" ? isNull(s.crsDeadLetters.resolvedAt) : undefined, q.tests === "1" ? undefined : eq(s.crsMessages.isTest, false)))
      .orderBy(desc(s.crsDeadLetters.createdAt)).limit(300);
    const [tc] = await db.select({ n: sql<number>`count(*)::int` }).from(s.crsDeadLetters).innerJoin(s.crsMessages, eq(s.crsMessages.id, s.crsDeadLetters.crsMessageId))
      .where(and(eq(s.crsDeadLetters.propertyId, auth.propertyId), eq(s.crsMessages.isTest, true), q.show === "open" ? isNull(s.crsDeadLetters.resolvedAt) : undefined));
    const logs = auth.permissions.has("integration.logs");
    return { testCount: tc?.n ?? 0, rows: rows.map((r) => ({ ...r, requestXml: logs && r.requestXml ? maskXml(r.requestXml) : null })) };
  });

  app.post("/integrations/shr/errors/:id/retry", { preHandler: can("integration.retry") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [e] = await db.select().from(s.crsDeadLetters).where(and(eq(s.crsDeadLetters.id, id), eq(s.crsDeadLetters.propertyId, auth.propertyId)));
    if (!e) throw new HttpError(404, "Error not found");
    return retryMessage(auth, req, e.crsMessageId);
  });

  app.post("/integrations/shr/errors/:id/ignore", { preHandler: can("integration.retry") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(5, "say why it's being ignored").max(500) }).parse(req.body);
    const [e] = await db.select().from(s.crsDeadLetters).where(and(eq(s.crsDeadLetters.id, id), eq(s.crsDeadLetters.propertyId, auth.propertyId)));
    if (!e) throw new HttpError(404, "Error not found");
    if (e.resolvedAt) throw new HttpError(409, "Already resolved");
    await db.update(s.crsDeadLetters).set({ resolvedAt: new Date(), resolvedBy: auth.user.id, resolution: "ignored", resolutionNote: reason }).where(eq(s.crsDeadLetters.id, id));
    await audit(auth, req, "integration.error_ignored", { errorId: id, reason: e.reason, code: e.remoteCode, note: reason });
    return { ok: true };
  });

  // ================================================================ Test Center (MOCK only)
  /** What the Test Center shows for the real SHR link. Only UAT/production ever talk to SHR. */
  function realConnection(c: Connection) {
    const env = c.environment as Environment;
    if (!c.enabled || env === "disabled" || env === "mock") return { state: "DISABLED", note: env === "mock" ? "Mock mode never contacts SHR." : "Interface is off." };
    if (env === "shadow") return { state: "NOT SENDING", note: "SHADOW builds messages but sends nothing." };
    if (!c.endpoint || !c.username || !c.passwordEnc) return { state: "NOT SET UP", note: `Enter the ${env.toUpperCase()} endpoint, username and password SHR gave you (Connection tab), then Test connection.` };
    if (c.consecutiveFailures > 0 || (c.lastErrorAt && (!c.lastSuccessAt || c.lastErrorAt > c.lastSuccessAt))) return { state: "FAILING", note: c.lastError ?? "Last attempt failed." };
    if (c.lastSuccessAt) return { state: "CONNECTED", note: `Last success ${c.lastSuccessAt.toISOString()}` };
    return { state: "NOT TESTED", note: "Press Test connection on the Connection tab." };
  }
  const testDeps = { db, secrets: ctx.secrets, send };
  async function mockConnection(auth: AuthContext) {
    const c = await conn(auth);
    if (!c.enabled || c.environment !== "mock") throw new HttpError(409, "Switch the interface on and set the environment to MOCK first. Mock tests never run in other environments.");
    return ensureMockCredentials(db, c, ctx.secrets);
  }
  const arrivalDays = (req: FastifyRequest) => (z.object({ arrival: z.enum(["future", "today"]).default("future") }).parse(req.body ?? {}).arrival === "today" ? 0 : 30);
  const runOne = async (auth: AuthContext, req: FastifyRequest, key: TestKey) => {
    const c = await mockConnection(auth);
    const run = await runTest({ ...testDeps, arrivalDays: arrivalDays(req) }, c, key, { userId: auth.user.id });
    return { ...run, details: auth.permissions.has("integration.logs") ? run.details : { assertions: (run.details as any).assertions } };
  };

  app.get("/integrations/shr/tests", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    const c = await conn(auth);
    const runs = await db.select({
      id: s.integrationTestRuns.id, createdAt: s.integrationTestRuns.createdAt, test: s.integrationTestRuns.test, result: s.integrationTestRuns.result,
      messageId: s.integrationTestRuns.messageId, reservationId: s.integrationTestRuns.reservationId, durationMs: s.integrationTestRuns.durationMs,
      environment: s.integrationTestRuns.environment, failureReason: s.integrationTestRuns.failureReason, runGroup: s.integrationTestRuns.runGroup,
      confirmationNumber: s.reservations.confirmationNumber,
    }).from(s.integrationTestRuns).leftJoin(s.reservations, eq(s.reservations.id, s.integrationTestRuns.reservationId))
      .where(eq(s.integrationTestRuns.propertyId, auth.propertyId)).orderBy(desc(s.integrationTestRuns.createdAt)).limit(150);
    return {
      catalog: TESTS, environment: c.environment, enabled: c.enabled, mockReady: c.enabled && c.environment === "mock",
      realConnection: realConnection(c), mockServer: "RUNNING", inboundEndpoint: inboundUrl(req), mockEndpoint: MOCK_ENDPOINT,
      lastTest: runs[0] ?? null, runs, mockData: await mockDataCount(db, auth.propertyId), inbox: mockInbox().slice(0, 20),
    };
  });

  app.post("/integrations/shr/tests/:key/run", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const { key } = z.object({ key: z.enum(TEST_KEYS as [TestKey, ...TestKey[]]) }).parse(req.params);
    return runOne(auth, req, key);
  });

  app.post("/integrations/shr/tests/run-all", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const c = await mockConnection(auth);
    const r = await runAll({ ...testDeps, arrivalDays: arrivalDays(req) }, c, auth.user.id);
    await audit(auth, req, "integration.mock_tests_run", { passed: r.passed, total: r.total, runGroup: r.runGroup });
    return { runGroup: r.runGroup, passed: r.passed, total: r.total, runs: r.runs.map((x) => ({ id: x.id, test: x.test, result: x.result, failureReason: x.failureReason, durationMs: x.durationMs, reservationId: x.reservationId, messageId: x.messageId })) };
  });

  app.get("/integrations/shr/tests/runs/:id", { preHandler: can("integration.logs") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [r] = await db.select().from(s.integrationTestRuns).where(and(eq(s.integrationTestRuns.id, id), eq(s.integrationTestRuns.propertyId, auth.propertyId)));
    if (!r) throw new HttpError(404, "Test result not found");
    const d = r.details as any;
    const [res] = r.reservationId ? await db.select({ confirmationNumber: s.reservations.confirmationNumber }).from(s.reservations).where(eq(s.reservations.id, r.reservationId)) : [];
    const [msg] = r.messageId ? await db.select({ id: s.crsMessages.id }).from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, auth.propertyId), eq(s.crsMessages.externalMessageId, r.messageId))) : [];
    return {
      ...r, confirmationNumber: res?.confirmationNumber ?? null, logId: msg?.id ?? null,
      details: { ...maskObject(d), requestXml: d?.requestXml ? maskXml(d.requestXml) : null, responseXml: d?.responseXml ? maskXml(d.responseXml) : null },
    };
  });

  /** Deletes the test result only; the message log and change history stay. */
  app.delete("/integrations/shr/tests/runs/:id", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [r] = await db.delete(s.integrationTestRuns).where(and(eq(s.integrationTestRuns.id, id), eq(s.integrationTestRuns.propertyId, auth.propertyId))).returning();
    if (!r) throw new HttpError(404, "Test result not found");
    await audit(auth, req, "integration.test_result_deleted", { test: r.test, result: r.result, at: r.createdAt });
    return { ok: true };
  });

  app.post("/integrations/shr/tests/cleanup", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const { confirm, history } = z.object({ confirm: z.string(), history: z.boolean().default(false) }).parse(req.body);
    if (confirm !== "DELETE MOCK DATA") throw new HttpError(400, 'Type DELETE MOCK DATA to confirm');
    return deleteMockData(db, auth.propertyId, auth.user.id, req.ip, { history });
  });

  /** Reset SHR setup: settings, mappings, errors, tests and certification back to a fresh start (Owner, never in production). */
  app.post("/integrations/shr/reset", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    if (!isOwner(auth)) throw new HttpError(403, "Only the Owner can reset the SHR setup");
    const { confirm } = z.object({ confirm: z.string() }).parse(req.body);
    if (confirm !== "RESET SHR") throw new HttpError(400, "Type RESET SHR to confirm");
    return resetShr(db, await conn(auth), auth.user.id, req.ip);
  });

  // Mock SHR buttons as their own endpoints (same runner, same real inbound path).
  const MOCK_ROUTES: Record<string, TestKey> = {
    reservation: "new_reservation", modification: "modification", cancellation: "cancellation", duplicate: "duplicate",
    "unknown-room": "unknown_room", "unknown-rate": "unknown_rate", "unknown-source": "unknown_source",
    "invalid-xml": "invalid_xml", "soap-fault": "soap_fault", "auth-failure": "auth_failure", timeout: "timeout", "http-500": "http_500",
  };
  for (const [path, key] of Object.entries(MOCK_ROUTES)) {
    app.post(`/mock/shr/${path}`, { preHandler: can("integration.config") }, async (req) => runOne(requireAuth(req), req, key));
  }
  /** The fake SHR endpoint itself (for manual testing with a SOAP tool). MOCK only. */
  app.post("/mock/shr/receive", { preHandler: can("integration.config") }, async (req, reply) => {
    await mockConnection(requireAuth(req));
    const r = await mockShrReceive(typeof req.body === "string" ? req.body : "");
    return reply.code(r.status).type("text/xml; charset=utf-8").send(r.body);
  });

  // ================================================================ Certification & cutover
  app.get("/integrations/shr/certification", { preHandler: can("integration.view") }, async (req) => {
    const auth = requireAuth(req);
    return certificationSummary(db, await conn(auth));
  });

  app.post("/integrations/shr/certification/:key", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    const { key } = z.object({ key: z.enum(CERTIFICATION.map((c) => c.key) as [string, ...string[]]) }).parse(req.params);
    const b = z.object({ status: z.enum(["passed", "failed"]), evidence: z.string().trim().min(3, "say what SHR confirmed (e.g. test case id, date)").max(1000) }).parse(req.body);
    const c = await conn(auth);
    if (c.environment !== "uat") throw new HttpError(409, "UAT results are recorded while the environment is UAT");
    await db.insert(s.integrationCertificationResults).values({ propertyId: auth.propertyId, integrationId: c.id, environment: "uat", testKey: key, status: b.status, evidence: b.evidence, recordedBy: auth.user.id })
      .onConflictDoUpdate({ target: [s.integrationCertificationResults.propertyId, s.integrationCertificationResults.integrationId, s.integrationCertificationResults.environment, s.integrationCertificationResults.testKey], set: { status: b.status, evidence: b.evidence, recordedBy: auth.user.id, recordedAt: new Date() } });
    await audit(auth, req, "integration.uat_result_recorded", { key, ...b });
    return certificationSummary(db, c);
  });

  app.post("/integrations/shr/uat-complete", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    if (!isOwner(auth)) throw new HttpError(403, "Only the Owner can mark UAT complete");
    const c = await conn(auth);
    const sum = await certificationSummary(db, c);
    if (sum.uat.passed < sum.uat.total) throw new HttpError(409, `UAT: ${sum.uat.passed} of ${sum.uat.total} passed. Record every UAT result first.`);
    await db.update(s.integrationConnections).set({ uatCompletedAt: new Date(), uatCompletedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.integrationConnections.id, c.id));
    await audit(auth, req, "integration.uat_completed", { uat: sum.uat });
    return { ok: true };
  });

  app.post("/integrations/shr/activate-production", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    if (!isOwner(auth)) throw new HttpError(403, "Only the Owner can activate SHR production");
    const b = z.object({
      confirm: z.string(), oldPmsConfirmed: z.literal(true, { message: "confirm the current PMS / old interface statement" }),
      endpoint: z.url(), username: z.string().trim().min(1).max(120), password: z.string().min(1).max(300),
    }).parse(req.body);
    if (b.confirm !== "ACTIVATE SHR PRODUCTION") throw new HttpError(400, "Type ACTIVATE SHR PRODUCTION to confirm");
    if (!b.endpoint.startsWith("https://")) throw new HttpError(400, "The production endpoint must start with https://");
    const c = await conn(auth);
    if (c.environment === "production") throw new HttpError(409, "Already in production");
    const r = await productionReadiness(db, c);
    if (!r.ready) throw new HttpError(409, `Not ready for production: ${r.reasons.join("; ")}`, { reasons: r.reasons });
    const [row] = await db.update(s.integrationConnections).set({
      enabled: true, environment: "production", endpoint: b.endpoint, username: b.username, passwordEnc: ctx.secrets.seal(b.password),
      productionActivatedAt: new Date(), productionActivatedBy: auth.user.id, consecutiveFailures: 0, updatedBy: auth.user.id, updatedAt: new Date(),
    }).where(eq(s.integrationConnections.id, c.id)).returning();
    await audit(auth, req, "integration.shr_production_activated", { endpointHost: hostOf(b.endpoint), username: b.username, oldPmsConfirmed: true }, { environment: c.environment });
    await db.insert(s.notifications).values({ propertyId: auth.propertyId, audiencePermission: "integration.view", severity: "warning", title: "SHR production interface activated", body: `By ${auth.user.displayName}. OnePMS now exchanges live reservations and ARI with SHR.`, linkPath: "#/settings/shr/connection" });
    return { connection: publicConnection(row!) };
  });

  app.post("/integrations/shr/deactivate", { preHandler: can("integration.config") }, async (req) => {
    const auth = requireAuth(req);
    if (!isOwner(auth)) throw new HttpError(403, "Only the Owner can take the interface out of production");
    const { environment } = z.object({ environment: z.enum(["disabled", "shadow", "uat"]) }).parse(req.body);
    const c = await conn(auth);
    const [row] = await db.update(s.integrationConnections).set({ environment, updatedBy: auth.user.id, updatedAt: new Date() }).where(eq(s.integrationConnections.id, c.id)).returning();
    await audit(auth, req, "integration.shr_environment_changed", { from: c.environment, to: environment });
    return { connection: publicConnection(row!) };
  });
};

export type { Connection };
