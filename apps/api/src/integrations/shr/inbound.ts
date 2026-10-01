/**
 * SHR → OnePMS: the one pipeline every inbound message goes through,
 * whether it comes from real SHR or from the Mock Test Center:
 *
 *   SOAP/XML parse → hotel code → interface on? → IP allow-list →
 *   WS-Security (username, password, timestamp, nonce) → message id →
 *   replay / idempotency check → routeShrMessage() → mapping →
 *   reservation service → acknowledgement → integration log.
 *
 * Unknown or unsupported messages never crash anything: they are kept,
 * logged, shown in Mapping Errors and answered with a SOAP fault / OTA error.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError } from "../../auth.js";
import { inboundCredentials, logSecurityEvent, type Connection, type Environment, type Secrets } from "./config.js";
import { ipAllowed, verifyShrSecurity } from "./security.js";
import {
  buildSoapEnvelope, buildSoapFault, generateMessageId, maskObject, maskXml, otaTimestamp, OTA_VERSION,
  parseOtaResult, parseSoapEnvelope, payloadHash, type ParsedEnvelope, type XmlNode, XmlError,
} from "./xml.js";
import {
  applyShrReservation, buildReservationAck, findHotelCode, mapShrReservation, OTA_ERROR, parseShrReservation, responseName, type MappingProblem,
} from "./reservations.js";

export interface InboundDeps { db: Db; secrets: Secrets }
export interface InboundRequest { xml: string; ip: string; authorization?: string | undefined; now?: Date }
export interface InboundResult { status: number; xml: string; messageRowId: string | null }

const RESERVATION_MESSAGES = ["OTA_HotelResNotifRQ", "OTA_HotelResModifyNotifRQ", "OTA_CancelRQ"];
/** Known but not supported yet (kept and answered with an error). TODO(SHR-DOCS): groups/blocks, add-on services. */
const UNSUPPORTED = ["OTA_HotelInvBlockNotifRQ", "OTA_HotelGroupNotifRQ", "OTA_HotelStayInfoNotifRQ", "OTA_HotelServiceNotifRQ"];

/** Only the SOAP Body counts for "same message": security headers change on every resend. */
export function bodyHash(xml: string) {
  const m = /<(?:[\w-]+:)?Body\b[^>]*>([\s\S]*)<\/(?:[\w-]+:)?Body\s*>/.exec(xml);
  return payloadHash(m ? m[1]!.trim() : xml);
}

const envelope = (body: XmlNode, relatesTo: string | null) =>
  buildSoapEnvelope({ body, messageId: generateMessageId(), ...(relatesTo ? { relatesTo } : {}) });

async function findConnection(db: Db, hotelCode: string | null) {
  const all = await db.select().from(s.integrationConnections).where(eq(s.integrationConnections.integration, "shr_htng"));
  if (hotelCode) return all.find((c) => (c.hotelCode ?? "").toLowerCase() === hotelCode.toLowerCase()) ?? null;
  const on = all.filter((c) => c.enabled && c.environment !== "disabled");
  return on.length === 1 ? on[0]! : null;
}

async function logRejected(db: Db, conn: Connection, o: { operation: string; claimedId: string | null; xml: string; response: string; error: string; reason: string }) {
  const [row] = await db.insert(s.crsMessages).values({
    propertyId: conn.propertyId, direction: "inbound", messageType: o.operation, operation: o.operation,
    externalMessageId: `${o.operation}-${randomUUID()}`, correlationId: o.claimedId, status: "dead_letter", payload: {},
    requestXml: maskXml(o.xml.slice(0, 200_000)), responseXml: o.response, httpStatus: 500, lastError: o.error,
    mode: conn.environment, integrationId: conn.id, isTest: conn.environment === "mock", attemptCount: 1, processedAt: new Date(),
  }).returning();
  await db.insert(s.crsDeadLetters).values({ propertyId: conn.propertyId, crsMessageId: row!.id, reason: o.reason, detail: o.error });
  await db.update(s.integrationConnections).set({ lastError: o.error, lastErrorAt: new Date(), lastInboundAt: new Date() }).where(eq(s.integrationConnections.id, conn.id));
  return row!.id;
}

/** The Fastify route and the mock generator both call this. */
export async function handleShrInbound(deps: InboundDeps, req: InboundRequest): Promise<InboundResult> {
  const { db } = deps;
  const now = req.now ?? new Date();

  // 1. XML / SOAP
  let env: ParsedEnvelope;
  try { env = parseSoapEnvelope(req.xml); } catch (e) {
    const reason = e instanceof XmlError ? e.message : "Unreadable message";
    const fault = buildSoapFault("soap:Client", reason);
    const conn = await findConnection(db, /HotelCode="([^"]{1,40})"/.exec(req.xml)?.[1] ?? null);
    const id = conn ? await logRejected(db, conn, { operation: "invalid_xml", claimedId: null, xml: req.xml, response: fault, error: reason, reason: "malformed_xml" }) : null;
    return { status: 500, xml: fault, messageRowId: id };
  }

  // 2. Which hotel (property isolation: the hotel code picks the connection and its credentials)
  const hotelCode = env.body ? findHotelCode(env.body) : null;
  const conn = await findConnection(db, hotelCode);
  if (!conn) return { status: 500, xml: buildSoapFault("soap:Client", hotelCode ? `Unknown hotel code ${hotelCode}` : "HotelCode is missing", env.messageId ?? undefined), messageRowId: null };
  const environment = conn.environment as Environment;
  if (!conn.enabled || environment === "disabled") {
    const fault = buildSoapFault("soap:Server", "The OnePMS SHR interface is switched off", env.messageId ?? undefined);
    const id = await logRejected(db, conn, { operation: "interface_off", claimedId: env.messageId, xml: req.xml, response: fault, error: "Received while the interface is switched off", reason: "interface_off" });
    return { status: 500, xml: fault, messageRowId: id };
  }

  // 3. IP allow-list and credentials
  // The allow-list holds SHR's real addresses, so it applies to SHADOW/UAT/production only. MOCK messages
  // come from the Test Center inside OnePMS (credentials are still checked).
  if (conn.environment !== "mock" && !ipAllowed(req.ip, (conn.allowedIps as string[]) ?? [])) {
    await logSecurityEvent(db, conn.propertyId, "inbound_ip_refused", { ip: req.ip });
    const fault = buildSoapFault("wsse:FailedAuthentication", "Not allowed from this address", env.messageId ?? undefined);
    const id = await logRejected(db, conn, { operation: "auth_failure", claimedId: env.messageId, xml: req.xml, response: fault, error: `Refused: ${req.ip} isn't on the allowed list`, reason: "auth_failure" });
    return { status: 500, xml: fault, messageRowId: id };
  }
  const check = verifyShrSecurity(env.security, req.authorization, inboundCredentials(conn, deps.secrets), now);
  if (!check.ok) {
    await db.update(s.integrationConnections).set({ authFailures: sql`${s.integrationConnections.authFailures} + 1` }).where(eq(s.integrationConnections.id, conn.id));
    await logSecurityEvent(db, conn.propertyId, "inbound_auth_failed", { ip: req.ip, reason: check.reason, claimedMessageId: env.messageId });
    const fault = buildSoapFault("wsse:FailedAuthentication", "Authentication failed", env.messageId ?? undefined);
    const id = await logRejected(db, conn, { operation: "auth_failure", claimedId: env.messageId, xml: req.xml, response: fault, error: `Authentication failed: ${check.reason}`, reason: "auth_failure" });
    return { status: 500, xml: fault, messageRowId: id };
  }

  // 4. Message id, replay and idempotency
  const messageId = env.messageId ?? (env.body?.["@_EchoToken"] ? String(env.body["@_EchoToken"]) : null);
  if (!messageId) return { status: 500, xml: buildSoapFault("soap:Client", "wsa:MessageID is required"), messageRowId: null };
  const hash = bodyHash(req.xml);
  const [existing] = await db.select().from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.crs, "shr"), eq(s.crsMessages.direction, "inbound"), eq(s.crsMessages.externalMessageId, messageId)));
  let rowId: string;
  if (existing) {
    if (existing.payloadHash !== hash) {
      await logSecurityEvent(db, conn.propertyId, "message_id_reused", { messageId, ip: req.ip });
      return { status: 500, xml: buildSoapFault("soap:Client", "This MessageID was already used for a different message", messageId), messageRowId: existing.id };
    }
    await db.insert(s.crsDeliveryAttempts).values({ crsMessageId: existing.id, attemptNumber: existing.attemptCount + 1, httpStatus: existing.httpStatus, error: "Delivered again (same message id and content)" });
    if (existing.status === "succeeded" || existing.status === "ignored_duplicate") {
      await db.update(s.crsMessages).set({ attemptCount: existing.attemptCount + 1, updatedAt: new Date() }).where(eq(s.crsMessages.id, existing.id));
      return { status: existing.httpStatus ?? 200, xml: existing.responseXml ?? envelope({}, messageId), messageRowId: existing.id };
    }
    if (existing.status === "processing") return { status: 500, xml: buildSoapFault("soap:Server", "Still processing this message; try again shortly", messageId), messageRowId: existing.id };
    // It failed before (e.g. a mapping was missing): process it again.
    await db.update(s.crsMessages).set({ status: "processing", attemptCount: existing.attemptCount + 1, requestXml: maskXml(req.xml), updatedAt: new Date() }).where(eq(s.crsMessages.id, existing.id));
    rowId = existing.id;
  } else {
    try {
      const [row] = await db.insert(s.crsMessages).values({
        propertyId: conn.propertyId, direction: "inbound", messageType: env.bodyName ?? "unknown", operation: env.bodyName ?? "unknown",
        externalMessageId: messageId, correlationId: env.relatesTo ?? messageId, status: "processing", payload: {},
        requestXml: maskXml(req.xml), payloadHash: hash, mode: environment, integrationId: conn.id, isTest: environment === "mock", attemptCount: 1,
      }).returning();
      rowId = row!.id;
    } catch (e: any) {
      if ((e?.cause?.code ?? e?.code) !== "23505") throw e;
      return { status: 500, xml: buildSoapFault("soap:Server", "Still processing this message; try again shortly", messageId), messageRowId: null };
    }
  }

  return processStored(deps, conn, env, { rowId, messageId, ip: req.ip, xmlBytes: req.xml.length });
}

/** Runs the router for a logged message and records the outcome (also used by Retry Processing). */
export async function processStored(deps: InboundDeps, conn: Connection, env: ParsedEnvelope, o: { rowId: string; messageId: string; ip: string; xmlBytes?: number }): Promise<InboundResult> {
  const { db } = deps;
  let routed: RouteResult;
  try {
    routed = await routeShrMessage(deps, { conn, env, messageId: o.messageId, ip: o.ip });
  } catch (e: any) {
    // Never crash the endpoint: keep the message, answer with a fault.
    routed = { status: "dead_letter", operation: env.bodyName ?? "unknown", httpStatus: 500, fault: buildSoapFault("soap:Server", "OnePMS couldn't process the message; it has been kept for review", o.messageId), problems: [{ reason: "processing_error", code: null, detail: String(e?.message ?? e) }], lastError: String(e?.message ?? e) };
  }
  const xml = routed.fault ?? envelope(routed.body ?? {}, o.messageId);
  await db.update(s.crsMessages).set({
    status: routed.status, operation: routed.operation, httpStatus: routed.httpStatus, responseXml: maskXml(xml),
    payload: maskObject(routed.parsed ?? env.body ?? {}) as Record<string, unknown>, mappingResult: routed.mapping ?? null, dbResult: routed.dbResult ?? null,
    reservationId: routed.reservationId ?? null, externalReservationId: routed.externalReservationId ?? null, crsConfirmation: routed.crsConfirmation ?? null,
    lastError: routed.lastError ?? null, processedAt: new Date(), updatedAt: new Date(),
  }).where(eq(s.crsMessages.id, o.rowId));
  for (const pr of routed.problems ?? []) {
    await db.insert(s.crsDeadLetters).values({ propertyId: conn.propertyId, crsMessageId: o.rowId, reason: pr.reason, remoteCode: pr.code, externalReservationId: routed.externalReservationId ?? null, detail: pr.detail });
  }
  const ok = routed.status === "succeeded";
  await db.update(s.integrationConnections).set({
    lastInboundAt: new Date(),
    ...(ok ? { lastSuccessAt: new Date(), ...(routed.reservationId ? { lastReservationAt: new Date() } : {}) } : { lastError: routed.lastError ?? "Message failed", lastErrorAt: new Date() }),
  }).where(eq(s.integrationConnections.id, conn.id));
  // Mock test errors are expected; they never alert staff.
  if (!ok && routed.problems?.length && conn.environment !== "mock") {
    await db.insert(s.notifications).values({ propertyId: conn.propertyId, audiencePermission: "integration.view", severity: "warning", title: "SHR message needs attention", body: routed.problems.map((p) => p.detail).join("; ").slice(0, 500), linkPath: "#/settings/shr/errors" });
  }
  return { status: routed.httpStatus, xml, messageRowId: o.rowId };
}

export interface RouteResult {
  status: "succeeded" | "dead_letter";
  operation: string;
  httpStatus: number;
  body?: XmlNode;
  fault?: string;
  parsed?: unknown;
  mapping?: unknown;
  dbResult?: unknown;
  problems?: MappingProblem[];
  reservationId?: string | null;
  externalReservationId?: string | null;
  crsConfirmation?: string | null;
  lastError?: string | null;
}

/** Decides what an inbound message is and hands it to the right handler. */
export async function routeShrMessage(deps: InboundDeps, c: { conn: Connection; env: ParsedEnvelope; messageId: string; ip: string }): Promise<RouteResult> {
  const { db } = deps;
  const { conn, env } = c;
  const name = env.bodyName ?? "";
  const body = env.body ?? {};
  const echo = body["@_EchoToken"] ? String(body["@_EchoToken"]) : null;

  if (RESERVATION_MESSAGES.includes(name)) {
    const rsName = responseName(name);
    const fail = (problems: MappingProblem[], extra: Partial<RouteResult> = {}): RouteResult => ({
      status: "dead_letter", operation: extra.operation ?? name, httpStatus: 200, problems, lastError: problems.map((p) => p.detail).join("; "),
      body: buildReservationAck({ rsName, echoToken: echo, ok: false, externalId: extra.externalReservationId ?? null, confirmationNumber: null,
        errors: problems.map((p) => ({ key: (p.reason in OTA_ERROR ? p.reason : "processing") as keyof typeof OTA_ERROR, text: p.detail })) }),
      ...extra,
    });
    let r;
    try { r = parseShrReservation(name, body); } catch (e: any) {
      return fail([{ reason: "invalid_reservation", code: null, detail: String(e?.message ?? e) }]);
    }
    const ids = { operation: r.operation, parsed: r, externalReservationId: r.externalId, crsConfirmation: r.crsConfirmation };
    if (r.hotelCode && conn.hotelCode && r.hotelCode.toLowerCase() !== conn.hotelCode.toLowerCase()) {
      return fail([{ reason: "hotel_code", code: r.hotelCode, detail: `Hotel code ${r.hotelCode} isn't this hotel (${conn.hotelCode})` }], ids);
    }
    const { mapped, problems } = await mapShrReservation(db, conn.propertyId, r);
    const mapping = { mapped, problems };
    if (problems.length) return fail(problems, { ...ids, mapping });
    if (conn.environment === "shadow") {
      return { status: "succeeded", httpStatus: 200, ...ids, mapping, dbResult: { shadow: true, note: `SHADOW: would ${r.operation} ${r.externalId}; nothing saved (your current PMS is still live)` },
        body: buildReservationAck({ rsName, echoToken: echo, ok: true, externalId: r.externalId, confirmationNumber: null, warnings: mapped?.warnings ?? [] }) };
    }
    try {
      const applied = await applyShrReservation(db, { propertyId: conn.propertyId, r, mapped, environment: conn.environment, isTest: conn.environment === "mock", messageId: c.messageId, ip: c.ip });
      return {
        status: "succeeded", httpStatus: 200, ...ids, mapping, dbResult: applied, reservationId: applied.reservationId,
        body: buildReservationAck({ rsName, echoToken: echo, ok: true, externalId: r.externalId, confirmationNumber: applied.confirmationNumber, warnings: applied.warnings, cancelled: applied.outcome === "cancelled" || applied.outcome === "already_cancelled" }),
      };
    } catch (e: any) {
      if (!(e instanceof HttpError)) throw e;
      const reason = e.status === 404 ? "not_found" : /sold out/i.test(e.message) ? "no_availability" : "reservation_rejected";
      return fail([{ reason, code: r.externalId, detail: e.message }], { ...ids, mapping });
    }
  }

  // An asynchronous answer from SHR to something OnePMS sent.
  if (/RS$/.test(name) || name === "Fault") {
    const [out] = env.relatesTo ? await db.select().from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.direction, "outbound"), eq(s.crsMessages.externalMessageId, env.relatesTo))) : [];
    const result = name === "Fault" ? { success: false, errors: [{ code: env.fault?.code ?? null, text: env.fault?.reason ?? "Fault" }], warnings: [] } : parseOtaResult(body);
    if (out) {
      await db.update(s.crsMessages).set(result.success
        ? { status: "succeeded", processedAt: new Date(), lastError: null, updatedAt: new Date() }
        : { status: "dead_letter", lastError: `SHR: ${result.errors.map((x) => x.text).join("; ")}`, updatedAt: new Date() }).where(eq(s.crsMessages.id, out.id));
    }
    return { status: "succeeded", operation: name === "Fault" ? "fault" : "ari_ack", httpStatus: 200, dbResult: { relatedTo: out?.id ?? null, success: result.success, errors: result.errors }, body: {} };
  }

  if (name === "OTA_PingRQ") {
    return { status: "succeeded", operation: "ping", httpStatus: 200, body: { OTA_PingRS: { "@_Version": OTA_VERSION, "@_TimeStamp": otaTimestamp(), ...(echo ? { "@_EchoToken": echo } : {}), Success: "", EchoData: String(body.EchoData ?? "") } } };
  }

  const unsupported = UNSUPPORTED.includes(name);
  const detail = unsupported ? `${name} (groups / blocks / services) isn't supported yet; the message was kept` : `Unknown message type "${name || "(empty body)"}"; the message was kept`;
  return {
    status: "dead_letter", operation: unsupported ? "unsupported" : "unknown", httpStatus: 500, lastError: detail,
    problems: [{ reason: unsupported ? "unsupported_message" : "unknown_message", code: name || null, detail }],
    fault: buildSoapFault("soap:Client", detail, c.messageId),
  };
}

/** Retry Processing for a stored inbound message (after a mapping was added). Uses the stored XML; credentials were checked when it arrived. */
export async function reprocessInbound(deps: InboundDeps, messageRowId: string) {
  const [m] = await deps.db.select().from(s.crsMessages).where(eq(s.crsMessages.id, messageRowId));
  if (!m || m.direction !== "inbound") throw new HttpError(404, "Message not found");
  if (!m.requestXml || m.operation === "invalid_xml" || m.operation === "auth_failure" || m.operation === "interface_off") throw new HttpError(409, "This message can't be processed again (it was refused before it was read)");
  if (m.status === "succeeded") throw new HttpError(409, "This message was already processed");
  const [conn] = await deps.db.select().from(s.integrationConnections).where(eq(s.integrationConnections.propertyId, m.propertyId));
  if (!conn?.enabled || conn.environment === "disabled") throw new HttpError(409, "Turn the SHR interface on first");
  let env: ParsedEnvelope;
  try { env = parseSoapEnvelope(m.requestXml); } catch (e: any) { throw new HttpError(409, `Stored message can't be read: ${e.message}`); }
  await deps.db.update(s.crsMessages).set({ status: "processing", attemptCount: m.attemptCount + 1, updatedAt: new Date() }).where(eq(s.crsMessages.id, m.id));
  await deps.db.insert(s.crsDeliveryAttempts).values({ crsMessageId: m.id, attemptNumber: m.attemptCount + 1, error: "Processed again by staff" });
  return processStored(deps, conn, env, { rowId: m.id, messageId: m.externalMessageId, ip: "staff-retry" });
}
