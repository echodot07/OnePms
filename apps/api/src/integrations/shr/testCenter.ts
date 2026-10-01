/**
 * SHR Mock Test Center.
 *
 * Inbound tests build a fake SHR message and POST it to the REAL inbound
 * endpoint (/api/integrations/shr/htng) through Fastify, so it runs the same
 * auth → parse → router → mapping → reservation service → ack → log path
 * real SHR messages will use. Outbound tests put a test message in the real
 * outbox and run the real sender against the in-process fake SHR.
 *
 * A test PASSES only when its assertions against the database hold,
 * never just because HTTP 200 came back. Only allowed in MOCK mode.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import { HttpError, type AuthContext } from "../../auth.js";
import { writeAudit } from "../../audit.js";
import { addDays, nightsBetween } from "../../domain/dates.js";
import { nightlyRates, sellableByNight } from "../../domain/stay.js";
import { cancelReservation } from "../../routes/reservations.js";
import { businessDate } from "../../routes/auth.js";
import type { Ctx } from "../../app.js";
import { inboundCredentials, type Connection, type Secrets } from "./config.js";
import { createShrSecurityHeader } from "./security.js";
import { buildSoapEnvelope, generateMessageId, otaTimestamp, OTA_VERSION, parseSoapEnvelope, parseOtaResult, type XmlNode } from "./xml.js";
import { clearMockInbox, setMockBehavior, mockInbox, type MockBehavior } from "./mockShr.js";
import { processOutbound, RETRY_MINUTES } from "./queue.js";

export type Send = (xml: string, headers?: Record<string, string>) => Promise<{ status: number; body: string }>;
/** arrivalDays: fake reservations arrive this many days after today (30 keeps them off tonight's desk). */
export interface TestDeps { db: Db; secrets: Secrets; send: Send; arrivalDays?: number }

export const TESTS = [
  { key: "new_reservation", label: "Send Fake New Reservation", group: "Reservations" },
  { key: "modification", label: "Send Fake Modification", group: "Reservations" },
  { key: "cancellation", label: "Send Fake Cancellation", group: "Reservations" },
  { key: "duplicate", label: "Send Duplicate Reservation", group: "Reservations" },
  { key: "unknown_room", label: "Send Unknown Room Code", group: "Mapping" },
  { key: "unknown_rate", label: "Send Unknown Rate Code", group: "Mapping" },
  { key: "unknown_source", label: "Send Unknown Source", group: "Mapping" },
  { key: "invalid_xml", label: "Send Invalid XML", group: "Failure" },
  { key: "soap_fault", label: "Send SOAP Fault", group: "Failure" },
  { key: "auth_failure", label: "Simulate Authentication Failure", group: "Failure" },
  { key: "timeout", label: "Simulate Timeout", group: "Failure" },
  { key: "http_500", label: "Simulate HTTP 500", group: "Failure" },
  { key: "retry_dead_letter", label: "Retry until Dead Letter", group: "Failure" },
  { key: "ari_inventory", label: "Generate Inventory Update", group: "ARI" },
  { key: "ari_rate", label: "Generate Rate Update", group: "ARI" },
  { key: "ari_stop_sell", label: "Generate Stop Sell", group: "ARI" },
  { key: "ari_open", label: "Generate Open", group: "ARI" },
  { key: "ari_min_los", label: "Generate Min LOS", group: "ARI" },
  { key: "ari_max_los", label: "Generate Max LOS", group: "ARI" },
  { key: "ari_cta", label: "Generate CTA", group: "ARI" },
  { key: "ari_ctd", label: "Generate CTD", group: "ARI" },
] as const;
export type TestKey = (typeof TESTS)[number]["key"];
export const TEST_KEYS = TESTS.map((t) => t.key) as TestKey[];

/** Certification checklist and which mock tests prove each item. Never an official SHR certification. */
export const CERTIFICATION = [
  { section: "Connection", key: "authentication", label: "Authentication", tests: ["new_reservation", "auth_failure"] },
  { section: "Connection", key: "hotel_code", label: "Hotel code", tests: ["new_reservation"] },
  { section: "Reservations", key: "new_reservation", label: "New reservation", tests: ["new_reservation"] },
  { section: "Reservations", key: "modify", label: "Modify", tests: ["modification"] },
  { section: "Reservations", key: "cancel", label: "Cancel", tests: ["cancellation"] },
  { section: "Reservations", key: "duplicate", label: "Duplicate", tests: ["duplicate"] },
  { section: "Mappings", key: "room_mapping", label: "Room mapping", tests: ["new_reservation"] },
  { section: "Mappings", key: "rate_mapping", label: "Rate mapping", tests: ["new_reservation"] },
  { section: "Mappings", key: "invalid_room", label: "Invalid room", tests: ["unknown_room"] },
  { section: "Mappings", key: "invalid_rate", label: "Invalid rate", tests: ["unknown_rate"] },
  { section: "ARI", key: "inventory", label: "Inventory", tests: ["ari_inventory"] },
  { section: "ARI", key: "rates", label: "Rates", tests: ["ari_rate"] },
  { section: "ARI", key: "open", label: "Open", tests: ["ari_open"] },
  { section: "ARI", key: "close", label: "Close (stop sell)", tests: ["ari_stop_sell"] },
  { section: "ARI", key: "cta", label: "CTA", tests: ["ari_cta"] },
  { section: "ARI", key: "ctd", label: "CTD", tests: ["ari_ctd"] },
  { section: "ARI", key: "min_los", label: "Min LOS", tests: ["ari_min_los"] },
  { section: "ARI", key: "max_los", label: "Max LOS", tests: ["ari_max_los"] },
  { section: "Error Handling", key: "timeout", label: "Timeout", tests: ["timeout"] },
  { section: "Error Handling", key: "bad_auth", label: "Bad auth", tests: ["auth_failure"] },
  { section: "Error Handling", key: "malformed_xml", label: "Malformed XML", tests: ["invalid_xml"] },
  { section: "Error Handling", key: "soap_fault", label: "SOAP fault", tests: ["soap_fault"] },
  { section: "Error Handling", key: "http_500", label: "HTTP 500", tests: ["http_500"] },
  { section: "Error Handling", key: "retry_behavior", label: "Retry behavior", tests: ["soap_fault", "retry_dead_letter"] },
] as const;

type Assertion = { name: string; ok: boolean; detail?: string };
interface Outcome {
  assertions: Assertion[];
  messageId?: string | null;
  reservationId?: string | null;
  requestXml?: string | null;
  responseXml?: string | null;
  parsed?: unknown;
  mapping?: unknown;
  dbResult?: unknown;
  ack?: unknown;
  retryHistory?: unknown;
}

const uniq = () => randomBytes(5).toString("hex").toUpperCase();

// ---------------------------------------------------------------- Fake SHR messages

export interface MockRes {
  hotelCode: string; messageId: string; externalId: string; confirmation: string; resStatus: "Commit" | "Modify" | "Cancel";
  roomCode: string; rateCode: string; sourceCode: string | null; guaranteeCode: string | null;
  arrival: string; departure: string; nightlyCents: number; adults: number; children: number;
  guest: { first: string; last: string; email: string; phone: string };
  special: string; cancellationNumber?: string;
}

/** An OTA_HotelResNotifRQ like SHR would send (per our reading of Generic HTNG; TODO(SHR-DOCS): compare with SHR's samples). */
export function mockReservationBody(m: MockRes): XmlNode {
  return {
    OTA_HotelResNotifRQ: {
      "@_Version": OTA_VERSION, "@_TimeStamp": otaTimestamp(), "@_EchoToken": m.messageId, "@_ResStatus": m.resStatus,
      POS: { Source: { BookingChannel: { "@_Type": "4", CompanyName: { "@_Code": m.sourceCode ?? "", "#text": "SHR Mock" } }, RequestorID: { "@_ID": "SHR-MOCK", "@_Type": "22" } } },
      HotelReservations: {
        HotelReservation: {
          "@_ResStatus": m.resStatus, "@_CreateDateTime": otaTimestamp(),
          UniqueID: { "@_Type": "14", "@_ID": m.externalId, "@_ID_Context": "SHR" },
          RoomStays: {
            RoomStay: {
              RoomTypes: { RoomType: { "@_RoomTypeCode": m.roomCode } },
              RatePlans: { RatePlan: { "@_RatePlanCode": m.rateCode } },
              RoomRates: { RoomRate: { "@_RoomTypeCode": m.roomCode, "@_RatePlanCode": m.rateCode, "@_NumberOfUnits": "1",
                Rates: { Rate: { "@_EffectiveDate": m.arrival, "@_ExpireDate": m.departure, "@_UnitMultiplier": "1", Base: { "@_AmountBeforeTax": (m.nightlyCents / 100).toFixed(2), "@_CurrencyCode": "USD" } } } } },
              GuestCounts: { GuestCount: [{ "@_AgeQualifyingCode": "10", "@_Count": String(m.adults) }, ...(m.children ? [{ "@_AgeQualifyingCode": "8", "@_Count": String(m.children) }] : [])] },
              TimeSpan: { "@_Start": m.arrival, "@_End": m.departure },
              ...(m.guaranteeCode ? { Guarantee: { "@_GuaranteeCode": m.guaranteeCode } } : {}),
              Total: { "@_AmountBeforeTax": ((m.nightlyCents * nightsBetween(m.arrival, m.departure).length) / 100).toFixed(2), "@_CurrencyCode": "USD" },
              BasicPropertyInfo: { "@_HotelCode": m.hotelCode },
              SpecialRequests: { SpecialRequest: { Text: m.special } },
            },
          },
          ResGuests: { ResGuest: { Profiles: { ProfileInfo: { Profile: { Customer: {
            PersonName: { GivenName: m.guest.first, Surname: m.guest.last },
            Telephone: { "@_PhoneNumber": m.guest.phone }, Email: m.guest.email,
            Address: { AddressLine: "100 Test Street", CityName: "Hazelwood", PostalCode: "63042", StateProv: { "@_StateCode": "MO" }, CountryName: { "@_Code": "US" } },
          } } } } } },
          ResGlobalInfo: { HotelReservationIDs: { HotelReservationID: [
            { "@_ResID_Type": "14", "@_ResID_Value": m.externalId, "@_ResID_Source": "SHR" },
            { "@_ResID_Type": "16", "@_ResID_Value": m.confirmation, "@_ResID_Source": "SHR-MOCK" },
            ...(m.cancellationNumber ? [{ "@_ResID_Type": "15", "@_ResID_Value": m.cancellationNumber, "@_ResID_Source": "SHR" }] : []),
          ] } },
        },
      },
    },
  };
}

/** Signs a body with the hotel's inbound credentials (as SHR would) and wraps it in SOAP. */
export function signedEnvelope(conn: Connection, secrets: Secrets, body: XmlNode, messageId: string, o: { wrongPassword?: boolean } = {}) {
  const c = inboundCredentials(conn, secrets);
  const sec = createShrSecurityHeader({ mode: c.mode, username: c.username ?? "", password: o.wrongPassword ? `${c.password}-WRONG` : c.password ?? "" });
  return { xml: buildSoapEnvelope({ body, messageId, action: Object.keys(body)[0]!, to: "/api/integrations/shr/htng", ...(sec.soap ? { security: sec.soap } : {}) }), headers: sec.http };
}

/** In MOCK mode the fake SHR needs inbound credentials: made once, stored encrypted. */
export async function ensureMockCredentials(db: Db, conn: Connection, secrets: Secrets) {
  if (conn.inboundUsername && conn.inboundPasswordEnc) return conn;
  const [row] = await db.update(s.integrationConnections).set({ inboundUsername: conn.inboundUsername ?? "shr-mock", inboundPasswordEnc: secrets.seal(randomBytes(18).toString("base64url")), updatedAt: new Date() })
    .where(eq(s.integrationConnections.id, conn.id)).returning();
  return row!;
}

// ---------------------------------------------------------------- Mappings the tests use

async function testMappings(db: Db, propertyId: string) {
  const maps = await db.select().from(s.crsMappings).where(and(eq(s.crsMappings.propertyId, propertyId), eq(s.crsMappings.crs, "shr"), eq(s.crsMappings.isActive, true)));
  const rooms = maps.filter((m) => m.mappingType === "room_type");
  const rates = maps.filter((m) => m.mappingType === "rate_plan" && !m.scope);
  const room = rooms.find((m) => m.remoteCode === "SQNS") ?? rooms[0];
  const rate = rates.find((m) => m.localCode === "BAR") ?? rates[0];
  const source = maps.find((m) => m.mappingType === "source" && m.remoteCode === "SHR-MOCK") ?? null;
  const guarantee = maps.find((m) => m.mappingType === "guarantee") ?? null;
  if (!room || !rate) throw new HttpError(409, "Add at least one room mapping and one rate mapping first (Mappings → Create mock mappings adds suggested ones).");
  return { room, rate, source, guarantee };
}

/**
 * Suggested starting mappings (same code on both sides), so the Mock Test
 * Center works out of the box. Existing mappings are never changed.
 * SHR-MOCK maps to the existing "SHR" reservation source.
 */
export async function createSuggestedMappings(db: Db, propertyId: string, userId: string) {
  const types = await db.select().from(s.roomTypes).where(and(eq(s.roomTypes.propertyId, propertyId), eq(s.roomTypes.isActive, true)));
  const plans = await db.select().from(s.ratePlans).where(and(eq(s.ratePlans.propertyId, propertyId), eq(s.ratePlans.isActive, true), inArray(s.ratePlans.code, ["BAR", "WEEKLY", "MONTHLY"])));
  const sources = await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), eq(s.lookupValues.list, "source")));
  const holds = await db.select().from(s.lookupValues).where(and(eq(s.lookupValues.propertyId, propertyId), eq(s.lookupValues.list, "hold_type")));
  const rows: (typeof s.crsMappings.$inferInsert)[] = [
    ...types.map((t) => ({ propertyId, mappingType: "room_type", localId: t.id, localCode: t.code, remoteCode: t.code, updatedBy: userId })),
    ...plans.map((p) => ({ propertyId, mappingType: "rate_plan", localId: p.id, localCode: p.code, remoteCode: p.code, currency: "USD", updatedBy: userId })),
    ...(sources.find((x) => x.code === "SHR") ? [{ propertyId, mappingType: "source", localCode: "SHR", remoteCode: "SHR-MOCK", updatedBy: userId }] : []),
    ...(holds.find((x) => x.code === "CC") ? [{ propertyId, mappingType: "guarantee", localCode: "CC", remoteCode: "GCC", updatedBy: userId }] : []),
  ];
  let added = 0;
  for (const r of rows) {
    const done = await db.insert(s.crsMappings).values(r).onConflictDoNothing().returning({ id: s.crsMappings.id });
    added += done.length;
  }
  return { added };
}

// ---------------------------------------------------------------- Runner

export async function runTest(deps: TestDeps, conn: Connection, key: TestKey, o: { userId: string; runGroup?: string }) {
  if (conn.environment !== "mock" || !conn.enabled) throw new HttpError(409, "Mock tests only run when the interface is on and the environment is MOCK.");
  const started = Date.now();
  let out: Outcome;
  let failure: string | null = null;
  try {
    out = await SCENARIOS[key](deps, conn);
  } catch (e: any) {
    out = { assertions: [{ name: "Test ran", ok: false, detail: String(e?.message ?? e) }] };
  }
  const failed = out.assertions.filter((a) => !a.ok);
  if (!out.assertions.length) failure = "No assertions ran";
  else if (failed.length) failure = failed.map((a) => `${a.name}${a.detail ? `: ${a.detail}` : ""}`).join(" · ");
  const [run] = await deps.db.insert(s.integrationTestRuns).values({
    propertyId: conn.propertyId, integrationId: conn.id, environment: "mock", runGroup: o.runGroup ?? null, test: key,
    result: failure ? "failed" : "passed", messageId: out.messageId ?? null, reservationId: out.reservationId ?? null,
    durationMs: Date.now() - started, failureReason: failure, createdBy: o.userId,
    details: { assertions: out.assertions, requestXml: out.requestXml ?? null, responseXml: out.responseXml ?? null, parsed: out.parsed ?? null, mapping: out.mapping ?? null, dbResult: out.dbResult ?? null, ack: out.ack ?? null, retryHistory: out.retryHistory ?? null },
  }).returning();
  await recordCertification(deps.db, conn, run!.id);
  // A passed test's errors were made on purpose: close them so they never sit in the open error list.
  if (!failure) await deps.db.update(s.crsDeadLetters).set({ resolvedAt: new Date(), resolvedBy: o.userId, resolution: "expected_test", resolutionNote: `Expected: made on purpose by the mock test "${key}", which passed` })
    .where(and(eq(s.crsDeadLetters.propertyId, conn.propertyId), isNull(s.crsDeadLetters.resolvedAt), sql`${s.crsDeadLetters.createdAt} >= ${new Date(started)}`,
      sql`exists (select 1 from crs_messages m where m.id = ${s.crsDeadLetters.crsMessageId} and m.is_test)`));
  return run!;
}

export async function runAll(deps: TestDeps, conn: Connection, userId: string) {
  const runGroup = randomUUID();
  const runs = [];
  for (const key of TEST_KEYS) runs.push(await runTest(deps, conn, key, { userId, runGroup }));
  return { runGroup, passed: runs.filter((r) => r.result === "passed").length, total: runs.length, runs };
}

/** Mock certification rows follow the latest run of each linked test. */
async function recordCertification(db: Db, conn: Connection, testRunId: string) {
  const latest = await db.execute(sql`select distinct on (test) test, result from integration_test_runs where property_id = ${conn.propertyId} and environment = 'mock' order by test, created_at desc`);
  const byTest = new Map(((latest as any).rows ?? latest as any[]).map((r: any) => [r.test, r.result]));
  for (const c of CERTIFICATION) {
    const results = c.tests.map((t) => byTest.get(t));
    if (results.some((r) => r == null)) continue;
    const status = results.every((r) => r === "passed") ? "passed" : "failed";
    await db.insert(s.integrationCertificationResults).values({ propertyId: conn.propertyId, integrationId: conn.id, environment: "mock", testKey: c.key, status, evidence: `Mock tests: ${c.tests.join(", ")}`, testRunId })
      .onConflictDoUpdate({ target: [s.integrationCertificationResults.propertyId, s.integrationCertificationResults.integrationId, s.integrationCertificationResults.environment, s.integrationCertificationResults.testKey], set: { status, testRunId, recordedAt: new Date() } });
  }
}

// ---------------------------------------------------------------- Scenarios

const check = (a: Assertion[], name: string, ok: boolean, detail?: string) => a.push({ name, ok, ...(detail && !ok ? { detail } : {}) });

async function bd(db: Db, propertyId: string) {
  const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
  return businessDate({ db } as unknown as Ctx, propertyId, p!.tz);
}

async function messageRow(db: Db, propertyId: string, messageId: string) {
  const [m] = await db.select().from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, propertyId), eq(s.crsMessages.direction, "inbound"), eq(s.crsMessages.externalMessageId, messageId)));
  return m ?? null;
}

async function defaultMock(deps: TestDeps, conn: Connection, over: Partial<MockRes> = {}): Promise<MockRes> {
  const maps = await testMappings(deps.db, conn.propertyId);
  const today = await bd(deps.db, conn.propertyId);
  const u = uniq();
  return {
    hotelCode: conn.hotelCode ?? "", messageId: generateMessageId(), externalId: `MOCK-SHR-${u}`, confirmation: `TEST-${u}`, resStatus: "Commit",
    roomCode: maps.room.remoteCode, rateCode: maps.rate.remoteCode, sourceCode: maps.source?.remoteCode ?? null, guaranteeCode: maps.guarantee?.remoteCode ?? null,
    arrival: addDays(today, deps.arrivalDays ?? 30), departure: addDays(today, (deps.arrivalDays ?? 30) + 2), nightlyCents: 7900, adults: 2, children: 0,
    guest: { first: "John", last: "TestGuest", email: "john.test@example.com", phone: "555-555-0100" },
    special: "This is a OnePMS SHR mock test reservation.", ...over,
  };
}

/** Sends a fake reservation through the real endpoint; returns the HTTP result, parsed ack and the log row. */
async function sendMock(deps: TestDeps, conn: Connection, m: MockRes, o: { wrongPassword?: boolean; rawXml?: string; body?: XmlNode } = {}) {
  const signed = signedEnvelope(conn, deps.secrets, o.body ?? mockReservationBody(m), m.messageId, o);
  const res = await deps.send(o.rawXml ?? signed.xml, signed.headers);
  let ack: ReturnType<typeof parseSoapEnvelope> | null = null;
  try { ack = parseSoapEnvelope(res.body); } catch { ack = null; }
  const row = await messageRow(deps.db, conn.propertyId, m.messageId);
  return { res, ack, row, request: signed.xml };
}

async function reservationByExternal(db: Db, propertyId: string, externalId: string) {
  return db.select().from(s.reservations).where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.externalReservationId, externalId)));
}

async function stayOf(db: Db, reservationId: string) {
  const [rr] = await db.select().from(s.reservationRooms).where(and(eq(s.reservationRooms.reservationId, reservationId), eq(s.reservationRooms.state, "active")));
  const nightly = rr ? await db.select().from(s.reservationNightlyRates).where(eq(s.reservationNightlyRates.reservationRoomId, rr.id)) : [];
  return { rr: rr ?? null, nightly };
}

const ackId = (ack: any, type: string) => {
  const rs = ack?.body;
  const ids = rs?.HotelReservations?.HotelReservation?.ResGlobalInfo?.HotelReservationIDs?.HotelReservationID;
  return (Array.isArray(ids) ? ids : ids ? [ids] : []).find((x: any) => x["@_ResID_Type"] === type)?.["@_ResID_Value"] ?? null;
};

async function createAndCheck(deps: TestDeps, conn: Connection, a: Assertion[], over: Partial<MockRes> = {}) {
  const m = await defaultMock(deps, conn, over);
  const sent = await sendMock(deps, conn, m);
  const [res] = await reservationByExternal(deps.db, conn.propertyId, m.externalId);
  return { m, sent, res: res ?? null };
}

const SCENARIOS: Record<TestKey, (deps: TestDeps, conn: Connection) => Promise<Outcome>> = {
  async new_reservation(deps, conn) {
    const a: Assertion[] = [];
    const maps = await testMappings(deps.db, conn.propertyId);
    const { m, sent, res } = await createAndCheck(deps, conn, a);
    const result = sent.ack?.body ? parseOtaResult(sent.ack.body) : null;
    check(a, "HTTP 200", sent.res.status === 200, `got ${sent.res.status}`);
    check(a, "Acknowledgement says Success", !!result?.success, JSON.stringify(result?.errors ?? sent.ack?.fault));
    check(a, "Reservation created", !!res);
    if (res) {
      const [g] = await deps.db.select().from(s.guests).where(eq(s.guests.id, res.primaryGuestId));
      const stay = await stayOf(deps.db, res.id);
      check(a, "External ID saved", res.externalReservationId === m.externalId);
      check(a, "Guest is John TestGuest", g?.firstName === "John" && g?.lastName === "TestGuest" && g?.email === "john.test@example.com", `${g?.firstName} ${g?.lastName} ${g?.email}`);
      check(a, "Arrival and departure", res.arrivalDate === m.arrival && res.departureDate === m.departure, `${res.arrivalDate} → ${res.departureDate}`);
      check(a, "Room type mapped correctly", stay.rr?.roomTypeId === maps.room.localId, `room type ${stay.rr?.roomTypeId}`);
      check(a, "Rate plan mapped correctly", stay.rr?.ratePlanId === maps.rate.localId);
      check(a, "Nightly rate $79.00", stay.nightly.length === 2 && stay.nightly.every((n) => n.amountCents === 7900), stay.nightly.map((n) => n.amountCents).join(","));
      check(a, "Marked as TEST (mock)", res.isTest && res.integrationEnvironment === "mock");
      check(a, "Acknowledgement carries the OnePMS confirmation", ackId(sent.ack, "10") === res.confirmationNumber, `${ackId(sent.ack, "10")} vs ${res.confirmationNumber}`);
      const [ev] = await deps.db.select().from(s.reservationEvents).where(and(eq(s.reservationEvents.reservationId, res.id), eq(s.reservationEvents.eventType, "created")));
      check(a, "Reservation history shows SHR + message id", (ev?.details as any)?.source === "SHR" && (ev?.details as any)?.messageId === m.messageId);
    }
    check(a, "Raw XML saved in the log", !!sent.row?.requestXml?.includes("OTA_HotelResNotifRQ"));
    check(a, "Integration log says succeeded", sent.row?.status === "succeeded", sent.row?.lastError ?? sent.row?.status);
    return { assertions: a, messageId: m.messageId, reservationId: res?.id ?? null, requestXml: sent.row?.requestXml ?? null, responseXml: sent.row?.responseXml ?? null, parsed: sent.row?.payload, mapping: sent.row?.mappingResult, dbResult: sent.row?.dbResult, ack: sent.ack?.body };
  },

  async modification(deps, conn) {
    const a: Assertion[] = [];
    const first = await createAndCheck(deps, conn, a);
    check(a, "Setup: reservation created", !!first.res, first.sent.row?.lastError ?? undefined);
    if (!first.res) return { assertions: a };
    const m2: MockRes = { ...first.m, messageId: generateMessageId(), resStatus: "Modify", departure: addDays(first.m.departure, 1), nightlyCents: 8900, guest: { ...first.m.guest, email: "john.modified@example.com", phone: "555-555-0199" } };
    const sent = await sendMock(deps, conn, m2);
    const all = await reservationByExternal(deps.db, conn.propertyId, first.m.externalId);
    const res = all[0];
    const stay = res ? await stayOf(deps.db, res.id) : null;
    const [g] = res ? await deps.db.select().from(s.guests).where(eq(s.guests.id, res.primaryGuestId)) : [];
    check(a, "Acknowledgement says Success", !!(sent.ack?.body && parseOtaResult(sent.ack.body).success), sent.row?.lastError ?? undefined);
    check(a, "Same OnePMS reservation (no copy)", all.length === 1 && res?.id === first.res.id);
    check(a, "Departure moved one night later", res?.departureDate === m2.departure, res?.departureDate);
    check(a, "Rate updated to $89.00", !!stay && stay.nightly.length === 3 && stay.nightly.every((n) => n.amountCents === 8900), stay?.nightly.map((n) => n.amountCents).join(","));
    check(a, "Guest email and phone updated", g?.email === "john.modified@example.com" && g?.phone === "555-555-0199", `${g?.email} ${g?.phone}`);
    const [aud] = res ? await deps.db.select().from(s.auditLog).where(and(eq(s.auditLog.subjectId, res.id), eq(s.auditLog.action, "reservation.shr_modified"))) : [];
    check(a, "Change history has before / after / SHR / message id", !!aud?.before && (aud?.after as any)?.source === "SHR" && (aud?.after as any)?.messageId === m2.messageId);
    return { assertions: a, messageId: m2.messageId, reservationId: res?.id ?? null, requestXml: sent.row?.requestXml ?? null, responseXml: sent.row?.responseXml ?? null, parsed: sent.row?.payload, mapping: sent.row?.mappingResult, dbResult: sent.row?.dbResult, ack: sent.ack?.body };
  },

  async cancellation(deps, conn) {
    const a: Assertion[] = [];
    const maps = await testMappings(deps.db, conn.propertyId);
    const m = await defaultMock(deps, conn);
    const nights = nightsBetween(m.arrival, m.departure);
    const soldBefore = await sellableByNight(deps.db, conn.propertyId, maps.room.localId!, nights);
    const created = await sendMock(deps, conn, m);
    const [res] = await reservationByExternal(deps.db, conn.propertyId, m.externalId);
    check(a, "Setup: reservation created", !!res, created.row?.lastError ?? undefined);
    if (!res) return { assertions: a };
    const cancel: MockRes = { ...m, messageId: generateMessageId(), resStatus: "Cancel", cancellationNumber: `CXL-${uniq()}` };
    const sent = await sendMock(deps, conn, cancel);
    const [after] = await deps.db.select().from(s.reservations).where(eq(s.reservations.id, res.id));
    const soldAfter = await sellableByNight(deps.db, conn.propertyId, maps.room.localId!, nights);
    check(a, "Acknowledgement says Success", !!(sent.ack?.body && parseOtaResult(sent.ack.body).success), sent.row?.lastError ?? undefined);
    check(a, "Status is cancelled", after?.status === "cancelled", after?.status);
    check(a, "Reservation kept (not deleted)", !!after);
    check(a, "Inventory released", JSON.stringify(soldAfter) === JSON.stringify(soldBefore), `${JSON.stringify(soldBefore)} → ${JSON.stringify(soldAfter)}`);
    const [aud] = await deps.db.select().from(s.auditLog).where(and(eq(s.auditLog.subjectId, res.id), eq(s.auditLog.action, "reservation.cancelled")));
    check(a, "Change history entry with the cancellation number", (aud?.after as any)?.cancellationNumber === cancel.cancellationNumber);
    const [ari] = await deps.db.select().from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.direction, "outbound"), eq(s.crsMessages.messageType, "ari_avail"), sql`${s.crsMessages.payload}->>'roomTypeId' = ${maps.room.localId}`)).orderBy(desc(s.crsMessages.updatedAt)).limit(1);
    check(a, "Availability update queued for SHR", !!ari);
    return { assertions: a, messageId: cancel.messageId, reservationId: res.id, requestXml: sent.row?.requestXml ?? null, responseXml: sent.row?.responseXml ?? null, parsed: sent.row?.payload, mapping: sent.row?.mappingResult, dbResult: sent.row?.dbResult, ack: sent.ack?.body };
  },

  async duplicate(deps, conn) {
    const a: Assertion[] = [];
    const m = await defaultMock(deps, conn);
    const body = mockReservationBody(m);
    const one = await sendMock(deps, conn, m, { body });
    const two = await sendMock(deps, conn, m, { body }); // same message id and bytes, fresh security header (as a real resend)
    const all = await reservationByExternal(deps.db, conn.propertyId, m.externalId);
    const row = await messageRow(deps.db, conn.propertyId, m.messageId);
    // A new message id for the same SHR booking must not make a second reservation either.
    const three = await sendMock(deps, conn, { ...m, messageId: generateMessageId() });
    const after = await reservationByExternal(deps.db, conn.propertyId, m.externalId);
    check(a, "First delivery accepted", one.res.status === 200 && !!all[0], one.row?.lastError ?? undefined);
    check(a, "Second delivery acknowledged safely", two.res.status === 200 && !!(two.ack?.body && parseOtaResult(two.ack.body).success));
    check(a, "Same acknowledgement both times", ackId(one.ack, "10") === ackId(two.ack, "10"));
    check(a, "Only one reservation exists", all.length === 1 && after.length === 1, `${after.length}`);
    check(a, "Log shows 2 deliveries of one message", (row?.attemptCount ?? 0) >= 2, `${row?.attemptCount}`);
    check(a, "Re-sent booking under a new message id didn't duplicate", three.res.status === 200 && after.length === 1);
    return { assertions: a, messageId: m.messageId, reservationId: all[0]?.id ?? null, requestXml: row?.requestXml ?? null, responseXml: row?.responseXml ?? null, parsed: row?.payload, dbResult: row?.dbResult, ack: two.ack?.body, retryHistory: row ? await deps.db.select().from(s.crsDeliveryAttempts).where(eq(s.crsDeliveryAttempts.crsMessageId, row.id)) : null };
  },

  unknown_room: (deps, conn) => unknownCode(deps, conn, { roomCode: `ZZ${uniq()}` }, "unknown_room_code", "402"),
  unknown_rate: (deps, conn) => unknownCode(deps, conn, { rateCode: `ZZ${uniq()}` }, "unknown_rate_code", "249"),
  unknown_source: (deps, conn) => unknownCode(deps, conn, { sourceCode: `UNKNOWN-${uniq()}` }, "unknown_source", "321"),

  async invalid_xml(deps, conn) {
    const a: Assertion[] = [];
    const bad = `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><OTA_HotelResNotifRQ><BasicPropertyInfo HotelCode="${conn.hotelCode}"/><Broken></OTA_HotelResNotifRQ></soap:Body></soap:Envelope>`;
    const before = await deps.db.select({ n: sql<number>`count(*)::int` }).from(s.reservations).where(eq(s.reservations.propertyId, conn.propertyId));
    const res = await deps.send(bad);
    const after = await deps.db.select({ n: sql<number>`count(*)::int` }).from(s.reservations).where(eq(s.reservations.propertyId, conn.propertyId));
    const [row] = await deps.db.select().from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.operation, "invalid_xml"))).orderBy(desc(s.crsMessages.createdAt)).limit(1);
    let fault = null; try { fault = parseSoapEnvelope(res.body).fault; } catch { /* checked below */ }
    check(a, "Answered with a SOAP fault (HTTP 500)", res.status === 500 && !!fault, `${res.status}`);
    check(a, "Server kept running and logged it", !!row && row.status === "dead_letter");
    check(a, "Raw XML kept for review", !!row?.requestXml?.includes("<Broken>"));
    check(a, "No reservation created", before[0]!.n === after[0]!.n);
    return { assertions: a, messageId: row?.externalMessageId ?? null, requestXml: row?.requestXml ?? bad, responseXml: res.body, ack: fault };
  },

  soap_fault: (deps, conn) => outboundFailure(deps, conn, "soap_fault", (row) => /SOAP fault/.test(row.lastError ?? "")),
  timeout: (deps, conn) => outboundFailure(deps, conn, "timeout", (row) => /Timeout/i.test(row.lastError ?? "")),
  http_500: (deps, conn) => outboundFailure(deps, conn, "http500", (row) => /HTTP 500/.test(row.lastError ?? "")),

  async retry_dead_letter(deps, conn) {
    const a: Assertion[] = [];
    const id = await queueTest(deps.db, conn, "ari_avail", await inventoryPayload(deps.db, conn), { attemptCount: RETRY_MINUTES.length });
    const [m] = await deps.db.select().from(s.crsMessages).where(eq(s.crsMessages.id, id));
    setMockBehavior(m!.externalMessageId, "http500");
    await processOutbound({ db: deps.db, secrets: deps.secrets }, { propertyId: conn.propertyId, ids: [id] });
    const [row] = await deps.db.select().from(s.crsMessages).where(eq(s.crsMessages.id, id));
    const [dl] = await deps.db.select().from(s.crsDeadLetters).where(eq(s.crsDeadLetters.crsMessageId, id));
    check(a, "After the last retry it becomes a dead letter", row?.status === "dead_letter", row?.status);
    check(a, "Dead letter recorded with the reason", dl?.reason === "retries_exhausted", dl?.reason);
    check(a, "Kept in the log (not deleted)", !!row);
    return { assertions: a, messageId: row?.externalMessageId ?? null, requestXml: row?.requestXml ?? null, responseXml: row?.responseXml ?? null, retryHistory: await deps.db.select().from(s.crsDeliveryAttempts).where(eq(s.crsDeliveryAttempts.crsMessageId, id)) };
  },

  async auth_failure(deps, conn) {
    const a: Assertion[] = [];
    const m = await defaultMock(deps, conn);
    const before = conn.authFailures;
    const sent = await sendMock(deps, conn, m, { wrongPassword: true });
    const [row] = await deps.db.select().from(s.crsMessages).where(and(eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.operation, "auth_failure"), eq(s.crsMessages.correlationId, m.messageId)));
    const [c] = await deps.db.select().from(s.integrationConnections).where(eq(s.integrationConnections.id, conn.id));
    const [sec] = await deps.db.select().from(s.auditLog).where(and(eq(s.auditLog.propertyId, conn.propertyId), eq(s.auditLog.action, "integration.security.inbound_auth_failed"))).orderBy(desc(s.auditLog.seq)).limit(1);
    check(a, "Refused with a FailedAuthentication fault", sent.res.status === 500 && /FailedAuthentication/.test(sent.ack?.fault?.code ?? ""), sent.ack?.fault?.code);
    check(a, "No reservation created", !(await reservationByExternal(deps.db, conn.propertyId, m.externalId)).length);
    check(a, "Logged (password masked)", !!row && !(row.requestXml ?? "").includes("-WRONG"));
    check(a, "Auth failure counted", (c?.authFailures ?? 0) > before);
    check(a, "Security event in change history", (sec?.after as any)?.claimedMessageId === m.messageId);
    return { assertions: a, messageId: m.messageId, requestXml: row?.requestXml ?? null, responseXml: sent.res.body, ack: sent.ack?.fault };
  },

  ari_inventory: (deps, conn) => ariTest(deps, conn, "ari_avail", async (deps2, conn2) => inventoryPayload(deps2.db, conn2), async (xml, deps2, conn2, p) => {
    const maps = await testMappings(deps2.db, conn2.propertyId);
    const counts = await sellableByNight(deps2.db, conn2.propertyId, maps.room.localId!, nightsBetween(p.from, p.to));
    return [
      ["OTA_HotelInvCountNotifRQ sent", xml.includes("OTA_HotelInvCountNotifRQ")],
      ["SHR room code used", xml.includes(`InvTypeCode="${maps.room.remoteCode}"`)],
      ["Counts match OnePMS availability", counts.every((c) => xml.includes(`Count="${c.count}"`)), JSON.stringify(counts)],
    ];
  }),
  ari_rate: (deps, conn) => ariTest(deps, conn, "ari_rate", async (deps2, conn2) => {
    const maps = await testMappings(deps2.db, conn2.propertyId);
    const today = await bd(deps2.db, conn2.propertyId);
    return { ratePlanId: maps.rate.localId, ratePlan: maps.rate.localCode, from: addDays(today, 30), to: addDays(today, 31) };
  }, async (xml, deps2, conn2, p) => {
    const maps = await testMappings(deps2.db, conn2.propertyId);
    const price = await nightlyRates(deps2.db, conn2.propertyId, maps.room.localId!, [p.from], maps.rate.localId!).catch(() => null);
    return [
      ["OTA_HotelRateAmountNotifRQ sent", xml.includes("OTA_HotelRateAmountNotifRQ")],
      ["SHR rate code used", xml.includes(`RatePlanCode="${maps.rate.remoteCode}"`)],
      ["Price matches OnePMS", !!price && xml.includes(`AmountBeforeTax="${(price[0]!.rateCents / 100).toFixed(2)}"`), price ? `${price[0]!.rateCents}` : "no price set"],
    ];
  }),
  ari_stop_sell: (deps, conn) => restrictionTest(deps, conn, { stopSell: true }, [`Restriction="Master" Status="Close"`]),
  ari_open: (deps, conn) => restrictionTest(deps, conn, {}, [`Restriction="Master" Status="Open"`, `Restriction="Arrival" Status="Open"`, `Restriction="Departure" Status="Open"`, `MinMaxMessageType="SetMinLOS" Time="1"`]),
  ari_min_los: (deps, conn) => restrictionTest(deps, conn, { minStay: 3 }, [`MinMaxMessageType="SetMinLOS" Time="3"`]),
  ari_max_los: (deps, conn) => restrictionTest(deps, conn, { maxStay: 7 }, [`MinMaxMessageType="SetMaxLOS" Time="7"`]),
  ari_cta: (deps, conn) => restrictionTest(deps, conn, { cta: true }, [`Restriction="Arrival" Status="Close"`]),
  ari_ctd: (deps, conn) => restrictionTest(deps, conn, { ctd: true }, [`Restriction="Departure" Status="Close"`]),
};

async function unknownCode(deps: TestDeps, conn: Connection, over: Partial<MockRes>, reason: string, otaCode: string): Promise<Outcome> {
  const a: Assertion[] = [];
  const m = await defaultMock(deps, conn, over);
  if (over.sourceCode) m.sourceCode = over.sourceCode;
  const sent = await sendMock(deps, conn, m);
  const errors = sent.ack?.body ? parseOtaResult(sent.ack.body).errors : [];
  const [dl] = sent.row ? await deps.db.select().from(s.crsDeadLetters).where(eq(s.crsDeadLetters.crsMessageId, sent.row.id)) : [];
  check(a, "Acknowledgement carries an OTA error", errors.some((e) => e.code === otaCode), JSON.stringify(errors));
  check(a, "No reservation created (nothing guessed)", !(await reservationByExternal(deps.db, conn.propertyId, m.externalId)).length);
  check(a, "Shown in Mapping Errors", dl?.reason === reason, dl?.reason);
  check(a, "Message kept for Retry Processing", sent.row?.status === "dead_letter" && !!sent.row.requestXml);
  return { assertions: a, messageId: m.messageId, requestXml: sent.row?.requestXml ?? null, responseXml: sent.row?.responseXml ?? null, parsed: sent.row?.payload, mapping: sent.row?.mappingResult, ack: sent.ack?.body };
}

async function queueTest(db: Db, conn: Connection, type: "ari_avail" | "ari_rate" | "ari_restriction", payload: Record<string, unknown>, extra: { attemptCount?: number } = {}) {
  const [m] = await db.insert(s.crsMessages).values({
    propertyId: conn.propertyId, direction: "outbound", messageType: type, operation: type, externalMessageId: `onepms-test-${randomUUID()}`,
    status: "queued", payload: { ...payload, test: true }, mode: "mock", isTest: true, integrationId: conn.id, attemptCount: extra.attemptCount ?? 0,
  }).returning();
  return m!.id;
}

async function inventoryPayload(db: Db, conn: Connection) {
  const maps = await testMappings(db, conn.propertyId);
  const today = await bd(db, conn.propertyId);
  return { roomTypeId: maps.room.localId, from: addDays(today, 30), to: addDays(today, 33), reasons: ["mock test"] };
}

async function outboundFailure(deps: TestDeps, conn: Connection, behavior: MockBehavior, errorMatches: (row: typeof s.crsMessages.$inferSelect) => boolean): Promise<Outcome> {
  const a: Assertion[] = [];
  const id = await queueTest(deps.db, conn, "ari_avail", await inventoryPayload(deps.db, conn));
  const [m] = await deps.db.select().from(s.crsMessages).where(eq(s.crsMessages.id, id));
  setMockBehavior(m!.externalMessageId, behavior);
  const now = new Date();
  await processOutbound({ db: deps.db, secrets: deps.secrets }, { propertyId: conn.propertyId, ids: [id], now, timeoutMs: 400 });
  const [row] = await deps.db.select().from(s.crsMessages).where(eq(s.crsMessages.id, id));
  const attempts = await deps.db.select().from(s.crsDeliveryAttempts).where(eq(s.crsDeliveryAttempts.crsMessageId, id));
  const wait = row?.nextAttemptAt ? (row.nextAttemptAt.getTime() - now.getTime()) / 60_000 : null;
  check(a, "Failure recognized", !!row && errorMatches(row), row?.lastError ?? undefined);
  check(a, "Retry scheduled (not dropped)", row?.status === "failed_retrying", row?.status);
  check(a, "First retry in about 1 minute", wait != null && wait >= 0.75 && wait <= 1.25, `${wait?.toFixed(2)} min`);
  check(a, "Attempt recorded with the request", attempts.length === 1 && !!attempts[0]!.requestBody);
  // Clean end state: it would keep retrying against the mock otherwise.
  await deps.db.update(s.crsMessages).set({ status: "dead_letter", lastError: `${row?.lastError} (mock test finished)` }).where(eq(s.crsMessages.id, id));
  return { assertions: a, messageId: row?.externalMessageId ?? null, requestXml: row?.requestXml ?? null, responseXml: row?.responseXml ?? null, retryHistory: attempts };
}

async function ariTest(deps: TestDeps, conn: Connection, type: "ari_avail" | "ari_rate" | "ari_restriction", payload: (deps: TestDeps, conn: Connection) => Promise<Record<string, any>>,
  checks: (xml: string, deps: TestDeps, conn: Connection, payload: Record<string, any>) => Promise<[string, boolean, string?][]>): Promise<Outcome> {
  const a: Assertion[] = [];
  const p = await payload(deps, conn);
  const id = await queueTest(deps.db, conn, type, p);
  await processOutbound({ db: deps.db, secrets: deps.secrets }, { propertyId: conn.propertyId, ids: [id] });
  const [row] = await deps.db.select().from(s.crsMessages).where(eq(s.crsMessages.id, id));
  const xml = row?.requestXml ?? "";
  check(a, "Sent through the outbound queue", row?.status === "succeeded", row?.lastError ?? (row?.dbResult as any)?.skipped ?? row?.status);
  check(a, "Mock SHR received it", mockInbox().some((i) => i.messageId === row?.externalMessageId));
  check(a, "Mock SHR answered Success", /<Success\s*\/>/.test(row?.responseXml ?? ""));
  for (const [name, ok, detail] of await checks(xml, deps, conn, p)) check(a, name, ok, detail);
  check(a, "Nothing sent to a real SHR address", !/https?:\/\//.test(String((row?.requestXml ?? "").match(/<wsa:To>([^<]*)</)?.[1] ?? "")));
  return { assertions: a, messageId: row?.externalMessageId ?? null, requestXml: xml, responseXml: row?.responseXml ?? null, mapping: row?.mappingResult, dbResult: row?.dbResult,
    retryHistory: await deps.db.select().from(s.crsDeliveryAttempts).where(eq(s.crsDeliveryAttempts.crsMessageId, id)) };
}

function restrictionTest(deps: TestDeps, conn: Connection, override: Record<string, unknown>, expect: string[]) {
  return ariTest(deps, conn, "ari_restriction", async (d, c) => {
    const maps = await testMappings(d.db, c.propertyId);
    const today = await bd(d.db, c.propertyId);
    // The override means the test never changes the hotel's real restrictions.
    return { roomTypeIds: [maps.room.localId], ratePlanId: maps.rate.localId, from: addDays(today, 30), to: addDays(today, 31), override };
  }, async (xml) => [
    ["OTA_HotelAvailNotifRQ sent", xml.includes("OTA_HotelAvailNotifRQ")],
    ...expect.map((e): [string, boolean, string] => [`Contains ${e}`, xml.includes(e), "not in the message"]),
  ]);
}

// ---------------------------------------------------------------- Cleanup

/**
 * "Delete Mock Test Data". Reservation history is append-only by design
 * (a database rule), so mock reservations are RETIRED, not erased: each is
 * cancelled through the normal cancel service (room nights go back to
 * inventory, history is kept) and marked mock_removed, which hides it from
 * every list, search and report.
 *
 * A reservation qualifies only when ALL are true: is_test, created in MOCK,
 * SHR id starts with MOCK-SHR-, and no folio charges/payments, not in house.
 * Real reservations can't match. One transaction; logs and test history stay.
 */
export async function deleteMockData(db: Db, propertyId: string, userId: string, ip: string, o: { history?: boolean } = {}) {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(s.reservations).where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.isTest, true),
      eq(s.reservations.integrationEnvironment, "mock"), like(s.reservations.externalReservationId, "MOCK-SHR-%")));
    const [user] = await tx.select().from(s.users).where(eq(s.users.id, userId));
    const auth: AuthContext = { sessionId: "mock-cleanup", user: user!, propertyId, roleName: "Owner", permissions: new Set(["reservation.cancel"]), mfaSetupRequired: false, origin: { source: "SHR mock cleanup" } };
    let deleted = 0;
    const kept: string[] = [];
    for (const r of rows) {
      const [money] = await tx.select({ n: sql<number>`count(*)::int` }).from(s.folioEntries).innerJoin(s.folios, eq(s.folios.id, s.folioEntries.folioId)).where(eq(s.folios.reservationId, r.id));
      if ((money?.n ?? 0) > 0 || r.status === "checked_in" || r.status === "checked_out") { kept.push(r.confirmationNumber); continue; }
      if (r.status === "confirmed" || r.status === "tentative") await cancelReservation(tx, auth, r.id, "Mock test data removed", { ip });
      await tx.update(s.reservations).set({ integrationEnvironment: "mock_removed", updatedAt: new Date() }).where(and(eq(s.reservations.id, r.id), eq(s.reservations.isTest, true)));
      deleted++;
    }
    // Errors the mock tests caused (on purpose) are closed; they stay in the log.
    const closed = await tx.update(s.crsDeadLetters).set({ resolvedAt: new Date(), resolvedBy: userId, resolution: "mock_cleanup", resolutionNote: "Mock test error cleared by Delete Mock Test Data" })
      .where(and(eq(s.crsDeadLetters.propertyId, propertyId), isNull(s.crsDeadLetters.resolvedAt),
        sql`exists (select 1 from crs_messages m where m.id = ${s.crsDeadLetters.crsMessageId} and m.is_test)`)).returning({ id: s.crsDeadLetters.id });
    // Alerts earlier mock tests raised are marked read (matched to a test error; real alerts are never touched).
    await tx.update(s.notifications).set({ readAt: new Date() }).where(and(eq(s.notifications.propertyId, propertyId), isNull(s.notifications.readAt),
      inArray(s.notifications.title, ["SHR message needs attention", "SHR update failed after all retries"]),
      sql`exists (select 1 from crs_dead_letters d join crs_messages m on m.id = d.crs_message_id where d.property_id = ${propertyId} and m.is_test and d.detail is not null and position(d.detail in ${s.notifications.body}) > 0)`));
    // Test history only when asked. Certification results stay: they're the record that mock testing passed.
    const history = o.history ? (await tx.delete(s.integrationTestRuns).where(eq(s.integrationTestRuns.propertyId, propertyId)).returning({ id: s.integrationTestRuns.id })).length : 0;
    await writeAudit(tx, { propertyId, actorUserId: userId, action: "integration.mock_data_deleted", subjectType: "integration", subjectId: "shr_htng", after: { removed: deleted, kept, errorsClosed: closed.length, historyDeleted: history }, ipAddress: ip });
    return { deleted, kept, errorsClosed: closed.length, historyDeleted: history };
  });
}

/**
 * "Reset SHR setup": back to a fresh start for testing. Never in production.
 * - mock reservations retired (as Delete Mock Test Data), test history and the certification checklist deleted
 * - all SHR mappings and SHR errors deleted
 * - settings back to defaults (off, DISABLED; hotel/chain code from the property), passwords removed
 * - real rate/availability changes still waiting for SHR are closed: SHR gets current numbers with Full ARI resync once connected
 * - the message log starts again from now (older rows are kept: delivery history is append-only by a database rule)
 * Real reservations, rates, room types and the current PMS are never touched. One transaction; recorded in the change history.
 */
export async function resetShr(db: Db, conn: Connection, userId: string, ip: string) {
  if (conn.environment === "production" || conn.productionActivatedAt) throw new HttpError(409, "The interface has been in production; it can't be reset. Deactivate it first and talk to SHR.");
  const out = await db.transaction(async (tx) => {
    const now = new Date();
    const mock = await deleteMockData(tx, conn.propertyId, userId, ip, { history: true });
    const cert = await tx.delete(s.integrationCertificationResults).where(eq(s.integrationCertificationResults.propertyId, conn.propertyId)).returning({ id: s.integrationCertificationResults.id });
    const maps = await tx.delete(s.crsMappings).where(and(eq(s.crsMappings.propertyId, conn.propertyId), eq(s.crsMappings.crs, "shr"))).returning({ id: s.crsMappings.id });
    const errs = await tx.delete(s.crsDeadLetters).where(eq(s.crsDeadLetters.propertyId, conn.propertyId)).returning({ id: s.crsDeadLetters.id });
    const pending = await tx.update(s.crsMessages).set({ status: "dead_letter", nextAttemptAt: null, lastError: "Closed by Reset SHR setup; SHR gets current numbers with Full ARI resync once connected", updatedAt: now })
      .where(and(eq(s.crsMessages.propertyId, conn.propertyId), eq(s.crsMessages.crs, "shr"), eq(s.crsMessages.direction, "outbound"), inArray(s.crsMessages.status, ["queued", "failed_retrying", "processing"])))
      .returning({ id: s.crsMessages.id });
    await tx.update(s.notifications).set({ readAt: now }).where(and(eq(s.notifications.propertyId, conn.propertyId), isNull(s.notifications.readAt), like(s.notifications.title, "SHR%")));
    const [p] = await tx.select().from(s.properties).where(eq(s.properties.id, conn.propertyId));
    await tx.update(s.integrationConnections).set({
      enabled: false, environment: "disabled", hotelCode: p?.shrHotelCode ?? p?.code ?? null, chainCode: p?.shrChainCode ?? null, remotePropertyId: null,
      username: null, passwordEnc: null, endpoint: null, inboundUsername: null, inboundPasswordEnc: null, authMode: "wsse_text", allowedIps: [], timeoutMs: 30000,
      lastSuccessAt: null, lastInboundAt: null, lastReservationAt: null, lastAriAt: null, lastError: null, lastErrorAt: null, consecutiveFailures: 0, authFailures: 0,
      uatCompletedAt: null, uatCompletedBy: null, historyFrom: now, updatedBy: userId, updatedAt: now,
    }).where(eq(s.integrationConnections.id, conn.id));
    const summary = { mockReservationsRemoved: mock.deleted, keptWithCharges: mock.kept, testResultsDeleted: mock.historyDeleted, certificationRowsDeleted: cert.length, mappingsDeleted: maps.length, errorsDeleted: errs.length, waitingUpdatesClosed: pending.length };
    await writeAudit(tx, { propertyId: conn.propertyId, actorUserId: userId, action: "integration.shr_reset", subjectType: "integration", subjectId: "shr_htng",
      before: { environment: conn.environment, enabled: conn.enabled, hotelCode: conn.hotelCode, endpoint: conn.endpoint, username: conn.username, inboundUsername: conn.inboundUsername, allowedIps: conn.allowedIps }, after: summary, ipAddress: ip });
    return summary;
  });
  clearMockInbox();
  return out;
}

/** Mock reservations not yet removed (production activation needs 0). */
export async function mockDataCount(db: Db, propertyId: string) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(s.reservations).where(and(eq(s.reservations.propertyId, propertyId), eq(s.reservations.isTest, true), eq(s.reservations.integrationEnvironment, "mock")));
  return r?.n ?? 0;
}
