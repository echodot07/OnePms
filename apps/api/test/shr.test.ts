/**
 * SHR Generic HTNG interface: XML/SOAP, WS-Security, inbound pipeline,
 * idempotency and replay, mapping errors, ARI triggers, retries, production
 * safety, permissions, secrets and mock cleanup.
 */
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { testHotel } from "./helpers.js";
import {
  buildSoapEnvelope, buildSoapFault, maskXml, parseSoapEnvelope, parseSoapFault, parseXml, XmlError, generateMessageId,
} from "../src/integrations/shr/xml.js";
import { createShrSecurityHeader, verifyShrSecurity } from "../src/integrations/shr/security.js";
import { assertEndpointAllowed, MOCK_ENDPOINT, ProductionBlocked } from "../src/integrations/shr/config.js";
import { nextRetryAt, RETRY_MINUTES } from "../src/integrations/shr/queue.js";
import { sendSoap, TransportError } from "../src/integrations/shr/soapClient.js";
import { parseShrReservation } from "../src/integrations/shr/reservations.js";
import { mockReservationBody, type MockRes } from "../src/integrations/shr/testCenter.js";
import { ranges } from "../src/integrations/shr/ari.js";

const BD = "2026-10-01";
const { call, owner, pg, app } = await testHotel(BD);
const IN_USER = "shr-in";
const IN_PASS = "In-Pass-12345";
const SETTINGS = { enabled: true, environment: "mock", hotelCode: "WELHAZ", authMode: "wsse_text", timeoutMs: 30000, allowedIps: [] as string[], inboundUsername: IN_USER, inboundPassword: IN_PASS };

let n = 0;
const res = (over: Partial<MockRes> = {}): MockRes => ({
  hotelCode: "WELHAZ", messageId: generateMessageId(), externalId: `SHR-T${++n}-${Date.now()}`, confirmation: `OTA-${n}`, resStatus: "Commit",
  roomCode: "QBSK", rateCode: "BAR", sourceCode: "SHR-MOCK", guaranteeCode: null, arrival: "2026-11-10", departure: "2026-11-12", nightlyCents: 7900,
  adults: 2, children: 0, guest: { first: "Ann", last: `Shr${n}`, email: `ann${n}@example.com`, phone: "555-555-0100" }, special: "Quiet room", ...over,
});
const envelope = (body: object, messageId: string, o: { password?: string; now?: Date; mode?: "wsse_text" | "wsse_digest" } = {}) => {
  const sec = createShrSecurityHeader({ mode: o.mode ?? "wsse_text", username: IN_USER, password: o.password ?? IN_PASS, ...(o.now ? { now: o.now } : {}) });
  return buildSoapEnvelope({ body, messageId, ...(sec.soap ? { security: sec.soap } : {}) });
};
/** Raw XML POST to the real SHR endpoint (the helper's call() sends JSON). */
const rawPost = async (xml: string) => {
  const r = await app.inject({ method: "POST", url: "/api/integrations/shr/htng", headers: { "content-type": "text/xml; charset=utf-8" }, payload: xml });
  let fault: any = null, ack: any = null;
  try { const e = parseSoapEnvelope(r.body); fault = e.fault; ack = e.body; } catch { /* not SOAP */ }
  return { status: r.statusCode, body: r.body, fault, ack };
};
const sendRes = async (m: MockRes, o: { password?: string; now?: Date } = {}) => rawPost(envelope(mockReservationBody(m), m.messageId, o));
const reservation = async (externalId: string) => (await pg.query(`select * from reservations where external_reservation_id = $1`, [externalId])).rows;

describe("XML, SOAP and security (unit)", () => {
  it("builds escaped SOAP and parses headers back", () => {
    const xml = buildSoapEnvelope({ messageId: "urn:uuid:1", action: "A", relatesTo: "urn:uuid:0", body: { OTA_PingRQ: { EchoData: `<b>"x" & 'y'</b>` } } });
    assert.ok(!xml.includes("<b>"), "values are escaped");
    const e = parseSoapEnvelope(xml);
    assert.equal(e.messageId, "urn:uuid:1");
    assert.equal(e.relatesTo, "urn:uuid:0");
    assert.equal(e.bodyName, "OTA_PingRQ");
    assert.equal(e.body!.EchoData, `<b>"x" & 'y'</b>`);
  });

  it("parses SOAP 1.1 and 1.2 faults", () => {
    const f = parseSoapEnvelope(buildSoapFault("soap:Server", "Boom"));
    assert.equal(f.fault!.code, "soap:Server");
    assert.equal(f.fault!.reason, "Boom");
    assert.deepEqual(parseSoapFault({ Code: { Value: "env:Sender" }, Reason: { Text: "Bad" } }).reason, "Bad");
  });

  it("refuses malformed XML and DOCTYPE / ENTITY (no XXE)", () => {
    assert.throws(() => parseXml("<a><b></a>"), XmlError);
    assert.throws(() => parseXml(`<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><a>&e;</a>`), /not allowed/);
    assert.throws(() => parseSoapEnvelope("<a/>"), /Not a SOAP envelope/);
  });

  it("masks passwords, nonces, card numbers and CVV, but not reservation ids", () => {
    const x = `<wsse:Password Type="t">secret</wsse:Password><wsse:Nonce>abc=</wsse:Nonce><PaymentCard CardNumber="4111111111111111" SeriesCode="123"/><CardNumber><PlainText>5555555555554444</PlainText></CardNumber><UniqueID ID="1234567890123456789"/>`;
    const m = maskXml(x);
    assert.ok(!m.includes("secret") && !m.includes("abc="));
    assert.ok(!m.includes("4111111111111111") && m.includes("************1111"));
    assert.ok(!m.includes("5555555555554444") && m.includes("4444"));
    assert.ok(m.includes(`SeriesCode="***"`));
    assert.ok(m.includes("1234567890123456789"), "a non-card number (fails Luhn) stays readable");
  });

  it("a booking number that happens to pass the card check stays intact; a card typed in a comment is masked", () => {
    const x = `<UniqueID ID="4012888888881881"/><HotelReservationID ResID_Value="4012888888881881"/><wsa:MessageID>4012888888881881</wsa:MessageID><Text>Card 4111111111111111 exp 12/29</Text><Comment Note="4111111111111111"/>`;
    const m = maskXml(x);
    assert.equal(m.split("4012888888881881").length - 1, 3, "IDs are never masked (Retry Processing re-reads them)");
    assert.ok(!m.includes("4111111111111111"), "a card number outside an ID field is still masked");
  });

  it("WS-Security: text and digest passwords, wrong password, stale timestamp, nonce replay", () => {
    const exp = { mode: "wsse_text" as const, username: "u", password: "p" };
    const read = (h: object) => parseSoapEnvelope(buildSoapEnvelope({ messageId: "m", body: { X: {} }, security: h })).security;
    assert.equal(verifyShrSecurity(read(createShrSecurityHeader({ ...exp }).soap!), undefined, exp).ok, true);
    assert.equal(verifyShrSecurity(read(createShrSecurityHeader({ ...exp, password: "nope" }).soap!), undefined, exp).ok, false);
    const old = createShrSecurityHeader({ ...exp, now: new Date(Date.now() - 10 * 60_000) }).soap!;
    assert.match((verifyShrSecurity(read(old), undefined, exp) as any).reason, /timestamp/);
    const dig = { ...exp, mode: "wsse_digest" as const };
    const d = read(createShrSecurityHeader(dig).soap!);
    assert.ok(!JSON.stringify(d).includes('"p"'), "digest doesn't carry the password");
    assert.equal(verifyShrSecurity(d, undefined, dig).ok, true);
    assert.match((verifyShrSecurity(d, undefined, dig) as any).reason, /replay/);
    const basic = { ...exp, mode: "basic" as const };
    assert.equal(verifyShrSecurity(null, createShrSecurityHeader(basic).http.authorization, basic).ok, true);
    assert.equal(verifyShrSecurity(null, undefined, basic).ok, false);
  });

  it("retry schedule is 1, 5, 15, 30, 60 minutes with jitter", () => {
    const now = new Date("2026-10-01T00:00:00Z");
    RETRY_MINUTES.forEach((min, i) => {
      for (const r of [0, 0.5, 0.999]) {
        const wait = (nextRetryAt(i + 1, now, () => r).getTime() - now.getTime()) / 60_000;
        assert.ok(wait >= min * 0.8 && wait <= min * 1.2, `${min}: ${wait}`);
      }
    });
    assert.deepEqual(RETRY_MINUTES, [1, 5, 15, 30, 60]);
  });

  it("mock can never reach a real SHR address; UAT can't reach production", () => {
    assert.doesNotThrow(() => assertEndpointAllowed("mock", MOCK_ENDPOINT));
    assert.throws(() => assertEndpointAllowed("mock", "https://crs.example.com/htng"), (e: any) => e instanceof ProductionBlocked && e.message === "Production SHR access is blocked while Mock Mode is enabled.");
    assert.throws(() => assertEndpointAllowed("shadow", "https://uat.example.com"), ProductionBlocked);
    assert.throws(() => assertEndpointAllowed("disabled", "https://uat.example.com"), ProductionBlocked);
    assert.throws(() => assertEndpointAllowed("uat", "http://uat.example.com"), /HTTPS/);
    assert.throws(() => assertEndpointAllowed("uat", "https://live.shr.example/htng", ["live.shr.example"]), /production SHR host/);
    assert.doesNotThrow(() => assertEndpointAllowed("uat", "https://uat.shr.example/htng", ["live.shr.example"]));
  });

  it("the SOAP client times out and never sends in MOCK to a real URL", async () => {
    const never = () => new Promise<{ status: number; body: string }>(() => {});
    await assert.rejects(sendSoap("uat", { url: "https://uat.example.com", xml: "<x/>", timeoutMs: 50 }, never), (e: any) => e instanceof TransportError && e.kind === "timeout");
    let called = false;
    await assert.rejects(sendSoap("mock", { url: "https://real.example.com", xml: "<x/>", timeoutMs: 50 }, async () => { called = true; return { status: 200, body: "" }; }), ProductionBlocked);
    assert.equal(called, false, "the transport was never called");
  });

  it("parses an OTA reservation: ids, dates, nightly prices, guest, source; card = last 4 only", () => {
    const body = mockReservationBody(res({ externalId: "SHR-1", confirmation: "EXP-9", nightlyCents: 8150 })) as any;
    body.OTA_HotelResNotifRQ.HotelReservations.HotelReservation.RoomStays.RoomStay.Guarantee = { "@_GuaranteeCode": "GCC", GuaranteesAccepted: { GuaranteeAccepted: { PaymentCard: { "@_CardCode": "VI", "@_CardNumber": "4111111111111111", "@_SeriesCode": "123" } } } };
    const xml = buildSoapEnvelope({ messageId: "m", body });
    const e = parseSoapEnvelope(xml);
    const r = parseShrReservation(e.bodyName!, e.body!);
    assert.equal(r.operation, "create");
    assert.equal(r.externalId, "SHR-1");
    assert.equal(r.otaConfirmation, "EXP-9");
    assert.equal(r.arrival, "2026-11-10");
    assert.equal(r.departure, "2026-11-12");
    assert.deepEqual(r.nightly, { "2026-11-10": 8150, "2026-11-11": 8150 }, "ExpireDate is exclusive");
    assert.equal(r.adults, 2);
    assert.equal(r.guest.lastName?.startsWith("Shr"), true);
    assert.equal(r.guest.country, "US");
    assert.equal(r.sourceCode, "SHR-MOCK");
    assert.equal(r.guaranteeCode, "GCC");
    assert.deepEqual(r.card, { brand: "VI", last4: "1111" });
    assert.ok(!JSON.stringify(r).includes("4111111111111111") && !JSON.stringify(r).includes("123\""));
  });

  it("ARI ranges merge consecutive equal days", () => {
    const d = ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-05"].map((date, i) => ({ date, v: i < 2 ? 3 : 2 }));
    assert.deepEqual(ranges(d).map((r) => [r.start, r.end, r.v]), [["2026-10-01", "2026-10-02", 3], ["2026-10-03", "2026-10-03", 2], ["2026-10-05", "2026-10-05", 2]]);
  });
});

describe("SHR inbound endpoint (real pipeline)", () => {
  let types: Record<string, string> = {};
  let manager = "";
  let desk = "";

  before(async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", SETTINGS, owner)).status, 200);
    assert.equal((await call("POST", "/api/integrations/shr/mappings/suggest", {}, owner)).status, 200);
    types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
    const roles = (await call("GET", "/api/roles", undefined, owner)).body;
    await call("POST", "/api/users", { email: "mgr@example.com", displayName: "Manager", roleId: roles.find((r: any) => r.name === "Manager").id, password: "manager pass 12" }, owner);
    await call("POST", "/api/users", { email: "fd@example.com", displayName: "Desk", roleId: roles.find((r: any) => r.name === "Front Desk").id, password: "front desk pass 1" }, owner);
    manager = (await call("POST", "/api/auth/login", { email: "mgr@example.com", password: "manager pass 12" })).cookie!;
    desk = (await call("POST", "/api/auth/login", { email: "fd@example.com", password: "front desk pass 1" })).cookie!;
  });

  it("a new SHR reservation goes through the reservation service: inventory, history, acknowledgement", async () => {
    const m = res();
    const soldBefore = (await pg.query(`select coalesce(sum(sold),0)::int s from room_type_inventory where room_type_id = $1 and stay_date in ('2026-11-10','2026-11-11')`, [types.QBSK])).rows[0].s;
    const r = await sendRes(m);
    assert.equal(r.status, 200, r.body);
    assert.ok("Success" in r.ack);
    const [row] = await reservation(m.externalId);
    assert.ok(row);
    assert.equal(row.channel, "shr_brand");
    assert.equal(row.source_code, "SHR");
    assert.equal(row.ota_confirmation, "OTA-" + n);
    const soldAfter = (await pg.query(`select sum(sold)::int s from room_type_inventory where room_type_id = $1 and stay_date in ('2026-11-10','2026-11-11')`, [types.QBSK])).rows[0].s;
    assert.equal(soldAfter, soldBefore + 2, "one room sold on each of the 2 nights");
    const [aud] = (await pg.query(`select actor_system, after from audit_log where subject_id = $1 and action = 'reservation.created'`, [row.id])).rows;
    assert.equal(aud.actor_system, "SHR");
    assert.equal(aud.after.messageId, m.messageId);
    const [ev] = (await pg.query(`select u.display_name from reservation_events e join users u on u.id = e.actor_user_id where e.reservation_id = $1`, [row.id])).rows;
    assert.equal(ev.display_name, "SHR Interface");
    const [msg] = (await pg.query(`select status, reservation_id, operation from crs_messages where external_message_id = $1`, [m.messageId])).rows;
    assert.deepEqual([msg.status, msg.reservation_id, msg.operation], ["succeeded", row.id, "create"]);
  });

  it("the SHR interface user can't sign in", async () => {
    const [u] = (await pg.query(`select is_active, password_hash from users where display_name = 'SHR Interface'`)).rows;
    assert.equal(u.is_active, false);
    assert.equal(u.password_hash, null);
  });

  it("replay: a message id reused with different content is refused", async () => {
    const m = res();
    assert.equal((await sendRes(m)).status, 200);
    const r = await sendRes({ ...m, departure: "2026-11-14" });
    assert.equal(r.status, 500);
    assert.match(r.fault.reason, /already used for a different message/);
    const [row] = (await pg.query(`select departure_date::text d from reservations where external_reservation_id = $1`, [m.externalId])).rows;
    assert.equal(row.d, "2026-11-12", "not changed");
    const ev = (await pg.query(`select count(*)::int n from audit_log where action = 'integration.security.message_id_reused'`)).rows[0];
    assert.equal(ev.n, 1);
  });

  it("a stale timestamp or wrong password is refused and logged, password masked", async () => {
    const m = res();
    const stale = await sendRes(m, { now: new Date(Date.now() - 15 * 60_000) });
    assert.equal(stale.status, 500);
    assert.match(stale.fault.code, /FailedAuthentication/);
    const wrong = await sendRes({ ...m, messageId: generateMessageId() }, { password: "WRONG-PASSWORD-XYZ" });
    assert.match(wrong.fault.code, /FailedAuthentication/);
    assert.equal((await reservation(m.externalId)).length, 0);
    const logs = (await pg.query(`select request_xml, last_error from crs_messages where operation = 'auth_failure'`)).rows;
    assert.ok(logs.length >= 2);
    assert.ok(logs.every((l: any) => !l.request_xml.includes("WRONG-PASSWORD-XYZ") && !l.request_xml.includes(IN_PASS)));
  });

  it("property isolation: another hotel code is refused", async () => {
    const r = await sendRes(res({ hotelCode: "OTHERHOTEL" }));
    assert.equal(r.status, 500);
    assert.match(r.fault.reason, /Unknown hotel code/);
  });

  it("card data: only the last 4 digits are kept; the CVV never", async () => {
    const m = res();
    const body = mockReservationBody(m) as any;
    body.OTA_HotelResNotifRQ.HotelReservations.HotelReservation.RoomStays.RoomStay.Guarantee = { GuaranteesAccepted: { GuaranteeAccepted: { PaymentCard: { "@_CardCode": "MC", "@_CardNumber": "5555555555554444", "@_SeriesCode": "987", "@_ExpireDate": "1229" } } } };
    const r = await rawPost(envelope(body, m.messageId));
    assert.equal(r.status, 200, r.body);
    const [msg] = (await pg.query(`select request_xml, payload::text p from crs_messages where external_message_id = $1`, [m.messageId])).rows;
    assert.ok(!msg.request_xml.includes("5555555555554444") && !msg.request_xml.includes(`"987"`));
    assert.ok(!msg.p.includes("5555555555554444") && !msg.p.includes(`"987"`));
    const [row] = await reservation(m.externalId);
    assert.match(row.comments, /••4444/);
    assert.ok(!JSON.stringify(row).includes("5555555555554444"));
  });

  it("oversell protection: SHR can't book more rooms than exist", async () => {
    const count = (await call("GET", "/api/rooms", undefined, owner)).body.filter((r: any) => r.roomTypeId === types.QBSKA && r.isActive !== false).length;
    const dates = { arrival: "2026-12-01", departure: "2026-12-02", roomCode: "QBSKA" };
    for (let i = 0; i < count; i++) assert.equal((await sendRes(res(dates))).status, 200);
    const last = res(dates);
    const r = await sendRes(last);
    assert.equal(r.status, 200, "answered with an OTA error, not a crash");
    assert.equal(r.ack.Errors.Error["@_Code"], "322");
    assert.equal((await reservation(last.externalId)).length, 0);
    const [dl] = (await pg.query(`select d.reason from crs_dead_letters d join crs_messages m on m.id = d.crs_message_id where m.external_message_id = $1`, [last.messageId])).rows;
    assert.equal(dl.reason, "no_availability");
  });

  it("modifying or cancelling an unknown reservation is an error, kept for review", async () => {
    const r = await sendRes(res({ resStatus: "Modify", externalId: "NOT-THERE-1" }));
    assert.equal(r.ack.Errors.Error["@_Code"], "245");
    const c = await sendRes(res({ resStatus: "Cancel", externalId: "NOT-THERE-2" }));
    assert.equal(c.ack.Errors.Error["@_Code"], "245");
  });

  it("cancelling twice is safe; the reservation is kept", async () => {
    const m = res();
    await sendRes(m);
    const c1 = await sendRes({ ...m, messageId: generateMessageId(), resStatus: "Cancel" });
    const c2 = await sendRes({ ...m, messageId: generateMessageId(), resStatus: "Cancel" });
    assert.ok("Success" in c1.ack && "Success" in c2.ack);
    const rows = await reservation(m.externalId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "cancelled");
    assert.match(rows[0].cancellation_reason, /SHR cancellation/);
  });

  it("unknown and unsupported messages are kept and answered safely", async () => {
    const id = generateMessageId();
    const r = await rawPost(envelope({ OTA_SomethingNewRQ: { "@_EchoToken": "x", BasicPropertyInfo: { "@_HotelCode": "WELHAZ" } } }, id));
    assert.equal(r.status, 500);
    assert.match(r.fault.reason, /Unknown message type/);
    const g = await rawPost(envelope({ OTA_HotelInvBlockNotifRQ: { InvBlocks: { InvBlock: { HotelRef: { "@_HotelCode": "WELHAZ" } } } } }, generateMessageId()));
    assert.match(g.fault.reason, /isn't supported yet/);
    const errs = (await call("GET", "/api/integrations/shr/errors?tests=1", undefined, owner)).body.rows;
    assert.ok(errs.some((e: any) => e.reason === "unknown_message" && e.messageId === id));
    assert.ok(errs.some((e: any) => e.reason === "unsupported_message"));
    const [health] = (await pg.query(`select 1 from crs_messages where external_message_id = $1 and request_xml like '%OTA_SomethingNewRQ%'`, [id])).rows;
    assert.ok(health, "raw payload preserved");
  });

  it("mapping error → add the mapping → Retry Processing creates the reservation", async () => {
    const m = res({ roomCode: "NEWROOM" });
    const r = await sendRes(m);
    assert.equal(r.ack.Errors.Error["@_Code"], "402");
    const err = (await call("GET", "/api/integrations/shr/errors?tests=1", undefined, owner)).body.rows.find((e: any) => e.messageId === m.messageId);
    assert.equal(err.reason, "unknown_room_code");
    assert.equal(err.remoteCode, "NEWROOM");
    const add = await call("POST", "/api/integrations/shr/mappings", { mappingType: "room_type", localId: types.PQSK, remoteCode: "NEWROOM" }, owner);
    assert.equal(add.status, 409, "PQSK is already mapped (one SHR code per room type)");
    const [existing] = (await call("GET", "/api/integrations/shr/mappings", undefined, owner)).body.mappings.filter((x: any) => x.mappingType === "room_type" && x.localCode === "PQSK");
    assert.equal((await call("PATCH", `/api/integrations/shr/mappings/${existing.id}`, { remoteCode: "NEWROOM" }, owner)).status, 200);
    const retry = await call("POST", `/api/integrations/shr/errors/${err.id}/retry`, {}, manager);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.status, "succeeded");
    const [row] = await reservation(m.externalId);
    assert.ok(row);
    const after = (await call("GET", "/api/integrations/shr/errors?show=all&tests=1", undefined, owner)).body.rows.find((e: any) => e.id === err.id);
    assert.equal(after.resolution, "reprocessed");
  });

  it("ignoring an error needs a reason and is in the change history", async () => {
    const m = res({ rateCode: "NOPE" });
    await sendRes(m);
    const err = (await call("GET", "/api/integrations/shr/errors?tests=1", undefined, owner)).body.rows.find((e: any) => e.messageId === m.messageId);
    assert.equal((await call("POST", `/api/integrations/shr/errors/${err.id}/ignore`, { reason: "" }, manager)).status, 400);
    assert.equal((await call("POST", `/api/integrations/shr/errors/${err.id}/ignore`, { reason: "Test booking from SHR support" }, manager)).status, 200);
    const [a] = (await pg.query(`select after from audit_log where action = 'integration.error_ignored' order by seq desc limit 1`)).rows;
    assert.equal(a.after.note, "Test booking from SHR support");
  });

  it("SHADOW mode checks and maps, but saves nothing", async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", { ...SETTINGS, environment: "shadow" }, owner)).status, 200);
    const m = res();
    const r = await sendRes(m);
    assert.ok("Success" in r.ack);
    assert.equal((await reservation(m.externalId)).length, 0);
    const [msg] = (await pg.query(`select db_result from crs_messages where external_message_id = $1`, [m.messageId])).rows;
    assert.equal(msg.db_result.shadow, true);
    assert.equal((await call("PUT", "/api/integrations/shr", { ...SETTINGS, enabled: false }, owner)).status, 200);
    const off = await sendRes(res());
    assert.match(off.fault.reason, /switched off/);
    assert.equal((await call("PUT", "/api/integrations/shr", SETTINGS, owner)).status, 200);
  });

  it("front desk changes queue ARI for SHR (never sent inline); MOCK leaves real changes queued", async () => {
    await pg.query(`delete from crs_messages where direction = 'outbound' and is_test = false`);
    const b = await call("POST", "/api/reservations", { guest: { firstName: "Desk", lastName: "Booking" }, arrivalDate: "2026-10-20", departureDate: "2026-10-22", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    assert.equal(b.status, 200);
    const r = await call("PUT", "/api/calendar/restrictions", { roomTypeIds: [types.QBSK], ratePlanId: null, from: "2026-10-25", to: "2026-10-26", minStay: 2, maxStay: 5, closedToArrival: false, closedToDeparture: false, stopSell: false }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const q = (await pg.query(`select message_type, status, payload from crs_messages where direction = 'outbound' and is_test = false order by created_at`)).rows;
    assert.ok(q.some((x: any) => x.message_type === "ari_avail" && x.payload.roomTypeId === types.QBSK && x.payload.from === "2026-10-20"));
    assert.ok(q.some((x: any) => x.message_type === "ari_restriction"));
    const run = await call("POST", "/api/integrations/shr/queue/process", {}, owner);
    assert.equal(run.status, 200);
    const still = (await pg.query(`select count(*)::int n from crs_messages where direction = 'outbound' and is_test = false and status = 'queued'`)).rows[0].n;
    assert.equal(still, q.length, "real changes wait for the real SHR");
  });

  it("secrets never leave the server", async () => {
    const g = await call("GET", "/api/integrations/shr", undefined, owner);
    const text = JSON.stringify(g.body);
    assert.ok(!text.includes(IN_PASS) && !text.includes("passwordEnc") && !text.includes("PasswordEnc"));
    assert.equal(g.body.connection.inboundPasswordSaved, true);
    const audit = (await pg.query(`select after::text a from audit_log where action = 'integration.shr_settings_updated'`)).rows;
    assert.ok(audit.every((x: any) => !x.a.includes(IN_PASS) && !x.a.includes("password_enc")));
    const stored = (await pg.query(`select inbound_password_enc from integration_connections`)).rows[0].inbound_password_enc;
    assert.ok(stored.startsWith("v1.") && !stored.includes(IN_PASS), "encrypted at rest");
  });

  it("permissions: front desk none; manager views, retries, but can't configure or see XML", async () => {
    assert.equal((await call("GET", "/api/integrations/shr", undefined, desk)).status, 403);
    assert.equal((await call("GET", "/api/integrations/shr", undefined, manager)).status, 200);
    assert.equal((await call("GET", "/api/integrations/shr/errors", undefined, manager)).status, 200);
    assert.equal((await call("PUT", "/api/integrations/shr", SETTINGS, manager)).status, 403);
    const msg = (await call("GET", "/api/integrations/shr/messages", undefined, manager)).body.rows[0];
    assert.equal((await call("GET", `/api/integrations/shr/messages/${msg.id}`, undefined, manager)).status, 403);
    assert.equal((await call("GET", `/api/integrations/shr/messages/${msg.id}`, undefined, owner)).status, 200);
    assert.equal((await call("POST", "/api/integrations/shr/tests/run-all", {}, manager)).status, 403);
  });

  it("production: not through Save, Owner only, typed confirmation, and every requirement met", async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", { ...SETTINGS, environment: "production" }, owner)).status, 400);
    await assert.rejects(pg.query(`update integration_connections set environment = 'production'`), /integration_connections_prod_chk/);
    const body = { confirm: "ACTIVATE SHR PRODUCTION", oldPmsConfirmed: true, endpoint: "https://crs.example.com/htng", username: "prod", password: "prod-pass" };
    assert.equal((await call("POST", "/api/integrations/shr/activate-production", body, manager)).status, 403);
    assert.equal((await call("POST", "/api/integrations/shr/activate-production", { ...body, confirm: "yes" }, owner)).status, 400);
    const r = await call("POST", "/api/integrations/shr/activate-production", body, owner);
    assert.equal(r.status, 409);
    assert.ok(r.body.reasons.some((x: string) => /UAT hasn't been marked complete/.test(x)));
    assert.ok(r.body.reasons.some((x: string) => /Mock tests/.test(x)));
    const cert = (await call("GET", "/api/integrations/shr/certification", undefined, owner)).body;
    assert.equal(cert.productionReady, false);
    assert.match(cert.note, /not SHR certification/);
  });

  it("mock tests refuse to run outside MOCK", async () => {
    assert.equal((await call("PUT", "/api/integrations/shr", { ...SETTINGS, environment: "uat", endpoint: "https://uat.example.com/htng" }, owner)).status, 200);
    const r = await call("POST", "/api/mock/shr/reservation", {}, owner);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /MOCK/);
    assert.equal((await call("PUT", "/api/integrations/shr", SETTINGS, owner)).status, 200);
  });

  it("Delete Mock Test Data: typed confirmation; only proven mock reservations; logs and history stay", async () => {
    const t = await call("POST", "/api/mock/shr/reservation", {}, owner);
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.equal(t.body.result, "passed", t.body.failureReason);
    const mockRes = t.body.reservationId;
    // A real SHR booking made in MOCK is still test data; a front-desk booking is real.
    const real = await call("POST", "/api/reservations", { guest: { firstName: "Real", lastName: "Guest" }, arrivalDate: "2026-10-05", departureDate: "2026-10-06", roomTypeId: types.QBSK, adults: 1, children: 0, channel: "phone" }, owner);
    // A mock reservation with a folio charge is kept (money is never deleted).
    const withCharge = await call("POST", "/api/mock/shr/reservation", {}, owner);
    const folio = (await call("GET", `/api/reservations/${withCharge.body.reservationId}/folio`, undefined, owner)).body.folio.id;
    const [code] = (await pg.query(`select code from transaction_codes where user_postable = true and is_active = true limit 1`)).rows;
    assert.ok(code);
    const post = await call("POST", `/api/folios/${folio}/charges`, { code: code.code, amountCents: 500, description: "test", idempotencyKey: `k-${Date.now()}` }, owner);
    assert.equal(post.status, 200, JSON.stringify(post.body));
    const logsBefore = (await pg.query(`select count(*)::int n from crs_messages`)).rows[0].n;
    const runsBefore = (await pg.query(`select count(*)::int n from integration_test_runs`)).rows[0].n;

    assert.equal((await call("POST", "/api/integrations/shr/tests/cleanup", { confirm: "delete" }, owner)).status, 400);
    const c = await call("POST", "/api/integrations/shr/tests/cleanup", { confirm: "DELETE MOCK DATA" }, owner);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.ok(c.body.deleted >= 1);
    assert.equal(c.body.kept.length, 1);
    const [gone] = (await pg.query(`select status, integration_environment from reservations where id = $1`, [mockRes])).rows;
    assert.deepEqual([gone.status, gone.integration_environment], ["cancelled", "mock_removed"], "retired: cancelled and hidden (history is append-only)");
    const list = (await call("GET", "/api/reservations?view=all", undefined, owner)).body.rows;
    assert.ok(!list.some((x: any) => x.id === mockRes), "hidden from reservation lists");
    const [realRow] = (await pg.query(`select status, is_test from reservations where id = $1`, [real.body.id])).rows;
    assert.deepEqual([realRow.status, realRow.is_test], ["confirmed", false], "real reservation untouched");
    const [charged] = (await pg.query(`select status, integration_environment from reservations where id = $1`, [withCharge.body.reservationId])).rows;
    assert.deepEqual([charged.status, charged.integration_environment], ["confirmed", "mock"], "mock with a charge kept");
    assert.equal((await pg.query(`select count(*)::int n from crs_messages`)).rows[0].n, logsBefore, "integration log kept");
    assert.equal((await pg.query(`select count(*)::int n from integration_test_runs`)).rows[0].n, runsBefore, "test history kept");
    assert.equal((await pg.query(`select count(*)::int n from reservations where external_reservation_id like 'SHR-T%'`)).rows[0].n > 0, true);
  });

  it("deleting a test result keeps the message log and change history", async () => {
    const t = await call("POST", "/api/mock/shr/cancellation", {}, owner);
    assert.equal(t.body.result, "passed", t.body.failureReason);
    const logs = (await pg.query(`select count(*)::int n from crs_messages`)).rows[0].n;
    const audit = (await pg.query(`select count(*)::int n from audit_log`)).rows[0].n;
    assert.equal((await call("DELETE", `/api/integrations/shr/tests/runs/${t.body.id}`, undefined, owner)).status, 200);
    assert.equal((await pg.query(`select count(*)::int n from crs_messages`)).rows[0].n, logs);
    assert.ok((await pg.query(`select count(*)::int n from audit_log`)).rows[0].n > audit, "deletion itself is recorded");
    const detail = await call("GET", `/api/integrations/shr/tests/runs/${t.body.id}`, undefined, owner);
    assert.equal(detail.status, 404);
  });
});
