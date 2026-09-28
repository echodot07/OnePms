import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { OWNER_PW, testHotel } from "./helpers.js";

const BD = "2026-10-01";
const { call, owner, pg, db: hotelDb, app } = await testHotel(BD);

let types: Record<string, string> = {};
let rooms: Record<string, string> = {};
let n = 0;
const key = () => `dev-key-${++n}-${Date.now()}`;
let fd1: any;
let desk: string;

before(async () => {
  types = Object.fromEntries((await call("GET", "/api/room-types", undefined, owner)).body.map((t: any) => [t.code, t.id]));
  // Map "101", "102" … to the first QBSK rooms, whatever their real numbers are.
  const q = (await call("GET", "/api/rooms", undefined, owner)).body.filter((r: any) => r.roomTypeId === types.QBSK);
  rooms = Object.fromEntries(q.slice(0, 9).map((r: any, i: number) => [String(101 + i), r.id]));
  const roles = (await call("GET", "/api/roles", undefined, owner)).body;
  const fd = roles.find((r: any) => r.name === "Front Desk");
  await call("POST", "/api/users", { email: "desk@example.com", displayName: "Desk Clerk", roleId: fd.id, password: "front desk pass 1" }, owner);
  desk = (await call("POST", "/api/auth/login", { email: "desk@example.com", password: "front desk pass 1" })).cookie!;
});

const walkIn = async (room: string, departureDate: string, first = "Dev", last = `Guest${room}`) => {
  const r = await call("POST", "/api/reservations", {
    guest: { firstName: first, lastName: last }, arrivalDate: BD, departureDate, roomTypeId: types.QBSK,
    roomId: rooms[room], adults: 1, children: 0, channel: "walk_in", checkInNow: true,
  }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id as string;
};

describe("stations and devices", () => {
  it("starts with three stations and no devices", async () => {
    const r = (await call("GET", "/api/stations", undefined, owner)).body;
    assert.deepEqual(r.stations.map((s: any) => s.code), ["BO", "FD1", "FD2"]);
    fd1 = r.stations.find((s: any) => s.code === "FD1");
    assert.equal(fd1.devices.length, 0);
  });

  it("adds clearly-labelled test devices to a station", async () => {
    assert.equal((await call("POST", `/api/stations/${fd1.id}/test-devices`, {}, owner)).body.added, 4);
    const sum = (await call("GET", `/api/stations/${fd1.id}/summary`, undefined, owner)).body;
    assert.equal(sum.terminal.testMode, true);
    assert.equal(sum.idScanner.testMode, true);
    assert.equal(sum.keyEncoder.testMode, true);
    assert.equal(sum.signaturePad.testMode, true);
  });

  it("test connection never claims real hardware is connected", async () => {
    const st = (await call("GET", "/api/stations", undefined, owner)).body.stations.find((s: any) => s.code === "FD1");
    const sim = await call("POST", `/api/devices/${st.devices[0].id}/test`, {}, owner);
    assert.equal(sim.body.status, "test");
    assert.match(sim.body.message, /does not prove/);
    const kb = await call("POST", "/api/devices", { kind: "id_scanner", name: "Lobby scanner", adapter: "keyboard", stationId: null, manufacturer: null, model: null, serialNumber: null, connection: "keyboard", address: null, isActive: true }, owner);
    assert.equal(kb.status, 200);
    const t = await call("POST", `/api/devices/${kb.body.id}/test`, {}, owner);
    assert.equal(t.body.status, "not_verified");
    const s4 = await call("POST", "/api/devices", { kind: "payment_terminal", name: "FD2 Shift4", adapter: "shift4", stationId: null, manufacturer: "Ingenico", model: "Lane/3000", serialNumber: null, connection: "network", address: null, isActive: true }, owner);
    const t2 = await call("POST", `/api/devices/${s4.body.id}/test`, {}, owner);
    assert.equal(t2.body.ok, false);
    assert.match(t2.body.message, /Shift4 onboarding/);
    const ev = (await call("GET", `/api/device-events?deviceId=${s4.body.id}`, undefined, owner)).body;
    assert.ok(ev.some((e: any) => e.event === "error"));
  });

  it("front desk can't change devices", async () => {
    assert.equal((await call("POST", `/api/stations/${fd1.id}/test-devices`, {}, desk)).status, 403);
  });
});

describe("payments use the station's terminal", () => {
  let res: string;
  it("records station, terminal and employee on a card payment", async () => {
    res = await walkIn("101", "2026-10-03");
    const f = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body;
    const r = await call("POST", `/api/folios/${f.folio.id}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: 5000, idempotencyKey: key() }, owner, { "x-onepms-station": fd1.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [row] = (await pg.query(`select station_id, device_id, terminal_id, created_by, business_date::text bd, folio_id from payment_transactions where id = $1`, [r.body.paymentId])).rows;
    assert.equal(row.station_id, fd1.id);
    assert.ok(row.device_id);
    assert.equal(row.bd, BD);
    assert.equal(row.folio_id, f.folio.id);
    const receipt = await call("GET", `/api/payments/${r.body.paymentId}/receipt`, undefined, owner);
    assert.match(receipt.body, /TEST MODE/);
    assert.match(receipt.body, /FD1 test payment terminal/);
  });

  it("refuses a real Shift4 terminal until certification (no silent simulation)", async () => {
    const st = (await call("GET", "/api/stations", undefined, owner)).body;
    const fd2 = st.stations.find((s: any) => s.code === "FD2");
    const s4 = st.unassigned.find((d: any) => d.adapter === "shift4");
    assert.equal((await call("PATCH", `/api/devices/${s4.id}`, { stationId: fd2.id }, owner)).status, 200);
    const f = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body;
    const r = await call("POST", `/api/folios/${f.folio.id}/payments`, { method: "card", cardBrand: "VISA", cardLast4: "4242", amountCents: 1000, idempotencyKey: key() }, owner, { "x-onepms-station": fd2.id });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /live card payments are off/);
    const [{ c }] = (await pg.query(`select count(*)::int c from payment_transactions where amount_cents = 1000`)).rows;
    assert.equal(c, 0);
  });

  it("card present goes through the station terminal; needs a terminal", async () => {
    const f = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body;
    const pay = (body: object, station?: string) => call("POST", `/api/folios/${f.folio.id}/payments`, { method: "card", cardBrand: "MC", amountCents: 2500, idempotencyKey: key(), entry: "terminal", ...body }, owner, station ? { "x-onepms-station": station } : {});
    const none = await pay({});
    assert.equal(none.status, 409);
    assert.match(none.body.error, /isn't set to a front-desk station/);
    const ok = await pay({ reference: "Front desk A" }, fd1.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const [row] = (await pg.query(`select card_present, device_id, card_last4 from payment_transactions where id = $1`, [ok.body.paymentId])).rows;
    assert.equal(row.card_present, true);
    assert.ok(row.device_id);
    assert.equal(row.card_last4, "4242");
    const entry = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body.entries.at(-1);
    assert.match(entry.description, /MC ••4242 \(terminal\) · ref Front desk A/);
    const declined = await pay({ testCardLast4: "0002" }, fd1.id);
    assert.equal(declined.status, 402);
    assert.match(declined.body.error, /declined/i);
  });

  it("an approved card is kept on file (token + last 4 only) and can be charged again without the card", async () => {
    const f = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body;
    const cards = f.cardsOnFile;
    assert.ok(cards.some((c: any) => c.brand === "MC" && c.last4 === "4242"), JSON.stringify(cards));
    assert.ok(cards.every((c: any) => !("processorToken" in c)), "the token never leaves the server");
    const mc = cards.find((c: any) => c.brand === "MC");
    const r = await call("POST", `/api/folios/${f.folio.id}/payments`, { method: "card", cardBrand: "VISA", amountCents: 1500, idempotencyKey: key(), entry: "on_file", paymentMethodId: mc.id }, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [row] = (await pg.query(`select card_present, payment_method_id, card_brand, device_id from payment_transactions where id = $1`, [r.body.paymentId])).rows;
    assert.equal(row.card_present, false);
    assert.equal(row.payment_method_id, mc.id);
    assert.equal(row.card_brand, "MC", "the saved card's brand, not what was clicked");
    assert.equal(row.device_id, null, "card on file doesn't use the terminal");
    // Paying again with the same card doesn't add a second copy.
    const again = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body.cardsOnFile.filter((c: any) => c.brand === "MC" && c.last4 === "4242");
    assert.equal(again.length, 1);
    const other = await walkIn("109", "2026-10-03", "Other", "Guest");
    const of = (await call("GET", `/api/reservations/${other}/folio`, undefined, owner)).body;
    const stolen = await call("POST", `/api/folios/${of.folio.id}/payments`, { method: "card", cardBrand: "MC", amountCents: 100, idempotencyKey: key(), entry: "on_file", paymentMethodId: mc.id }, owner);
    assert.equal(stolen.status, 404, "another guest's card can't be used");
  });
});

describe("ID scanning", () => {
  let res: string;
  let scan: any;
  it("test scanner fills the fields for review, nothing saved to the guest yet", async () => {
    res = await walkIn("102", "2026-10-03", "Maria", "Rivera");
    const r = await call("POST", "/api/id-scans", { source: "test", sample: 0, reservationId: res, stationId: fd1.id }, desk);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    scan = r.body;
    assert.equal(scan.status, "pending_review");
    assert.equal(scan.testMode, true);
    assert.equal(scan.fields.lastName, "Rivera");
    assert.equal(scan.fields.dateOfBirth, "1988-04-12");
    assert.equal(scan.fields.issuingRegion, "MO");
    // Front desk has no ID-detail permission: number masked.
    assert.equal(scan.canSeeFullId, false);
    assert.equal(scan.fields.idNumber, "••••6789");
    const [row] = (await pg.query(`select fields_enc from id_scans where id = $1`, [scan.id])).rows;
    assert.ok(!row.fields_enc.includes("R123456789"), "full ID number is encrypted at rest");
  });

  it("owner sees the full number; front desk can't open ID images", async () => {
    assert.equal((await call("GET", `/api/id-scans/${scan.id}`, undefined, owner)).body.fields.idNumber, "R123456789");
    assert.equal((await call("GET", `/api/id-scans/${scan.id}/image`, undefined, desk)).status, 403);
  });

  it("approval saves the reviewed fields and records who approved", async () => {
    const r = await call("POST", `/api/id-scans/${scan.id}/approve`, { fields: { ...scan.fields, city: "Florissant" } }, desk);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.fieldsChanged.includes("dateOfBirth"));
    const g = (await pg.query(`select date_of_birth::text dob, id_last4, city from guests where id = $1`, [r.body.guestId])).rows[0];
    assert.equal(g.dob, "1988-04-12");
    assert.equal(g.id_last4, "6789");
    const ids = (await call("GET", `/api/guests/${r.body.guestId}/ids`, undefined, owner)).body;
    // Masked until someone allowed presses Reveal; the reveal is recorded.
    assert.equal(ids.ids[0].number, null);
    assert.equal(ids.ids[0].numberLast4, "6789");
    assert.equal(ids.ids[0].verifiedBy, "Desk Clerk");
    assert.equal((await call("POST", `/api/guest-identifications/${ids.ids[0].id}/reveal`, {}, desk)).status, 403);
    assert.equal((await call("POST", `/api/guest-identifications/${ids.ids[0].id}/reveal`, {}, owner)).body.number, "R123456789");
    const viewed = (await pg.query(`select action from audit_log where action = 'guest.id_viewed' and subject_id = $1`, [r.body.guestId])).rows;
    assert.equal(viewed.length, 1);
    assert.equal((await call("POST", `/api/id-scans/${scan.id}/approve`, { fields: {} }, desk)).status, 409);
    const audit = (await pg.query(`select action from audit_log where subject_id = $1 order by created_at`, [scan.id])).rows.map((x: any) => x.action);
    assert.deepEqual(audit, ["id_scan.created", "id_scan.approved"]);
  });

  it("flags a duplicate guest and blocks an expired ID until acknowledged", async () => {
    const res2 = await walkIn("103", "2026-10-03", "James", "Carter");
    const again = await call("POST", "/api/id-scans", { source: "test", sample: 0, reservationId: res2 }, desk);
    assert.ok(again.body.warnings.some((w: any) => w.code === "duplicate" && /Rivera/.test(w.message)));
    const exp = await call("POST", "/api/id-scans", { source: "test", sample: 1, reservationId: res2 }, desk);
    assert.ok(exp.body.warnings.some((w: any) => w.code === "expired" && w.severity === "stop"));
    const no = await call("POST", `/api/id-scans/${exp.body.id}/approve`, { fields: exp.body.fields }, desk);
    assert.equal(no.status, 409);
    assert.match(no.body.error, /expired/);
    assert.equal((await call("POST", `/api/id-scans/${exp.body.id}/approve`, { fields: exp.body.fields, acknowledgeWarnings: true }, desk)).status, 200);
  });

  it("keyboard scanner text (AAMVA barcode) is parsed", async () => {
    const raw = "@\n\x1e\nANSI 636030090002DL00410278ZM03190008DLDAQX1234567\nDCSDOE\nDACJANE\nDBB02031990\nDBA02032031\nDAJIL\n";
    const r = await call("POST", "/api/id-scans", { source: "keyboard", raw }, desk);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.fields.firstName, "Jane");
    assert.equal(r.body.fields.expiresOn, "2031-02-03");
    assert.equal(r.body.testMode, false);
  });

  it("phone link: one-time, sends the ID into this check-in only", async () => {
    const link = await call("POST", "/api/capture-sessions", { purpose: "id_scan", reservationId: res, stationId: fd1.id }, desk);
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.match(link.body.qrSvg, /<svg/);
    const token = link.body.url.split("/capture/")[1];
    const info = await call("GET", `/api/public/capture/${token}`);
    assert.equal(info.body.purpose, "id_scan");
    const sent = await call("POST", `/api/public/capture/${token}/id`, { fields: { firstName: "Maria", lastName: "Rivera", idNumber: "R123456789", expiresOn: "2029-04-12" } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.equal((await call("POST", `/api/public/capture/${token}/id`, { fields: { firstName: "X" } })).status, 410);
    const st = (await call("GET", `/api/capture-sessions/${link.body.id}`, undefined, desk)).body;
    assert.equal(st.status, "used");
    const got = (await call("GET", `/api/id-scans/${st.resultId}`, undefined, desk)).body;
    assert.equal(got.source, "phone");
    assert.equal(got.reservationId, res);
    assert.equal((await call("GET", `/api/public/capture/not-a-real-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`)).status, 404);
  });
});

describe("electronic keys", () => {
  let res: string;
  it("are off until the owner picks a lock system", async () => {
    res = await walkIn("104", "2026-10-03");
    assert.equal((await call("POST", `/api/reservations/${res}/keys`, { action: "new", count: 2 }, desk)).status, 409);
  });

  it("vendor lock systems can't be turned on without an interface", async () => {
    const cfg = (await call("GET", "/api/interfaces", undefined, owner)).body.keys.settings;
    const r = await call("PUT", "/api/interfaces/keys", { provider: "salto", settings: cfg }, owner);
    assert.equal(r.status, 400);
    assert.equal((await call("PUT", "/api/interfaces/keys", { provider: "test", settings: cfg }, owner)).status, 200);
  });

  it("issues, duplicates and cancels keys with who/when/room/expiry", async () => {
    const a = await call("POST", `/api/reservations/${res}/keys`, { action: "new", count: 2, stationId: fd1.id, trigger: "check_in" }, desk);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.testMode, true);
    assert.ok(a.body.expiresAt);
    await call("POST", `/api/reservations/${res}/keys`, { action: "duplicate", count: 1, stationId: fd1.id }, desk);
    let k = (await call("GET", `/api/reservations/${res}/keys`, undefined, desk)).body;
    assert.equal(k.activeKeys, 3);
    assert.equal(k.events[0].by, "Desk Clerk");
    await call("POST", `/api/reservations/${res}/keys`, { action: "revoke", trigger: "check_out" }, desk);
    k = (await call("GET", `/api/reservations/${res}/keys`, undefined, desk)).body;
    assert.equal(k.activeKeys, 0);
  });
});

describe("documents and signatures", () => {
  let tpl: any;
  let res: string;
  let docId: string;
  const sig = "data:image/png;base64," + Buffer.alloc(200, 7).toString("base64");

  it("has starting templates", async () => {
    const r = (await call("GET", "/api/document-templates", undefined, owner)).body;
    tpl = r.templates.find((t: any) => t.kind === "registration_card");
    assert.ok(tpl);
    assert.ok(r.templates.some((t: any) => t.kind === "receipt"));
  });

  it("requires required acknowledgments before signing", async () => {
    res = await walkIn("106", "2026-10-03", "Sign", "Here");
    const r = await call("POST", `/api/reservations/${res}/documents/sign`, { templateId: tpl.id, signerName: "Sign Here", answers: {}, signatureDataUrl: sig, method: "screen" }, desk);
    assert.equal(r.status, 400);
  });

  it("signs, attaches to reservation, guest and folio, and freezes the text", async () => {
    const full = (await call("GET", `/api/document-templates/${tpl.id}`, undefined, owner)).body;
    const answers = Object.fromEntries(full.content.blocks.filter((b: any) => b.type === "checkbox").map((b: any) => [b.id, true]));
    const r = await call("POST", `/api/reservations/${res}/documents/sign`, { templateId: tpl.id, signerName: "Sign Here", answers, signatureDataUrl: sig, method: "screen" }, desk);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    docId = r.body.id;
    const [row] = (await pg.query(`select guest_id, folio_id, template_version from signed_documents where id = $1`, [docId])).rows;
    assert.ok(row.guest_id && row.folio_id);
    assert.equal(row.template_version, 1);

    // Owner edits the template: new version, signed copy unchanged.
    const changed = { ...full.content, title: "Registration Card (new wording)" };
    const put = await call("PUT", `/api/document-templates/${tpl.id}`, { content: changed, note: "wording" }, owner);
    assert.equal(put.body.currentVersion, 2);
    const html = (await call("GET", `/api/signed-documents/${docId}`, undefined, desk)).body;
    assert.ok(!html.includes("new wording"));
    const meta = (await call("GET", `/api/signed-documents/${docId}?format=json`, undefined, desk)).body;
    assert.equal(meta.intact, true);
    assert.equal(meta.templateVersion, 1);
    const pdf = await call("GET", `/api/signed-documents/${docId}?format=pdf`, undefined, desk);
    assert.equal(pdf.status, 200);
    assert.ok(String(pdf.body).startsWith("%PDF"));
    // Signed documents can't be edited in the database.
    await assert.rejects(pg.query(`update signed_documents set signer_name = 'X' where id = $1`, [docId]));
  });

  it("front desk can't edit templates; history can be restored", async () => {
    assert.equal((await call("PUT", `/api/document-templates/${tpl.id}`, { name: "Hacked" }, desk)).status, 403);
    const r = await call("POST", `/api/document-templates/${tpl.id}/restore/1`, {}, owner);
    assert.equal(r.body.version, 3);
  });

  it("phone signing link signs once", async () => {
    const full = (await call("GET", `/api/document-templates/${tpl.id}`, undefined, owner)).body;
    const answers = Object.fromEntries(full.content.blocks.filter((b: any) => b.type === "checkbox").map((b: any) => [b.id, true]));
    const link = (await call("POST", "/api/capture-sessions", { purpose: "signature", reservationId: res, templateId: tpl.id }, desk)).body;
    const token = link.url.split("/capture/")[1];
    const info = (await call("GET", `/api/public/capture/${token}`)).body;
    assert.match(info.document.html, /Registration Card/);
    assert.equal((await call("POST", `/api/public/capture/${token}/signature`, { signerName: "Sign Here", answers, signatureDataUrl: sig })).status, 200);
    assert.equal((await call("POST", `/api/public/capture/${token}/signature`, { signerName: "Sign Here", answers, signatureDataUrl: sig })).status, 410);
    const docs = (await call("GET", `/api/reservations/${res}/documents`, undefined, desk)).body;
    assert.equal(docs.length, 2);
    assert.ok(docs.some((d: any) => d.method === "phone"));
  });
});

describe("settlement", () => {
  let batch: any;
  it("Settlement is locked until the password is typed again (wrong password refused and recorded)", async () => {
    const locked = await call("GET", "/api/settlement/summary", undefined, owner);
    assert.equal(locked.status, 423);
    assert.equal(locked.body.settlementLocked, true);
    assert.equal((await call("PUT", "/api/interfaces/settlement", { settings: { portalUrl: "", closeBatchAtNightAudit: true, toleranceCents: 0, requirePassword: false } }, owner)).status, 423, "its settings are locked too");
    assert.equal((await call("PUT", "/api/interfaces/settlement", { settings: { portalUrl: "", closeBatchAtNightAudit: true, toleranceCents: 0 } }, owner)).status, 200, "the Night Audit page's close-batch switch still saves");
    assert.equal((await call("GET", "/api/settlement/lock", undefined, owner)).body.unlocked, false);
    assert.equal((await call("POST", "/api/settlement/unlock", { password: "wrong password" }, owner)).status, 401);
    const ok = await call("POST", "/api/settlement/unlock", { password: OWNER_PW }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.minutes, 15);
    assert.equal((await call("GET", "/api/settlement/lock", undefined, owner)).body.unlocked, true);
    const actions = (await pg.query(`select action from audit_log where action like 'settlement.unlock%' order by seq`)).rows.map((r: any) => r.action);
    assert.deepEqual(actions, ["settlement.unlock_failed", "settlement.unlocked"]);
  });

  it("front desk can't see settlement; owner can", async () => {
    assert.equal((await call("GET", "/api/settlement/summary", undefined, desk)).status, 403);
    const s = (await call("GET", "/api/settlement/summary", undefined, owner)).body;
    assert.equal(s.capabilities.mode, "simulate");
    assert.ok(s.openBatch.count >= 1);
  });

  it("closes a test batch and finds its transactions", async () => {
    const r = await call("POST", "/api/settlement/batches/close", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    batch = r.body;
    assert.equal(batch.mode, "simulate");
    assert.equal(batch.pmsBatchNumber, 1);
    const txns = (await call("GET", `/api/settlement/transactions?pmsBatch=1&last4=4242`, undefined, owner)).body;
    assert.ok(txns.length >= 1);
    assert.ok(txns.every((t: any) => t.batch === "#1"));
    assert.equal((await call("POST", "/api/settlement/batches/close", {}, owner)).status, 409);
    // Every card transaction matched a folio line (or a deposit), so it settled.
    assert.equal(batch.status, "settled");
    assert.equal(batch.matchCheck.ok, true);
    assert.equal(batch.matchCheck.cardNetCents, batch.matchCheck.folioNetCents + batch.matchCheck.depositNetCents);
  });

  it("a card transaction missing from the folios holds the batch until checked again or settled anyway (with a reason)", async () => {
    // A card sale that never reached a folio (e.g. a failed posting).
    const [f] = (await pg.query(`select id, property_id from folios limit 1`)).rows;
    await pg.query(`insert into payment_transactions (property_id, folio_id, type, status, amount_cents, idempotency_key, business_date, method, purpose, card_brand, card_last4, mode)
      values ($1, $2, 'sale', 'approved', 1234, 'orphan-sale-test', $3, 'card', 'folio', 'VISA', '1111', 'simulate')`, [f.property_id, f.id, BD]);
    const r = await call("POST", "/api/settlement/batches/close", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "held");
    assert.equal(r.body.settledAt, null);
    assert.equal(r.body.matchCheck.ok, false);
    assert.equal(r.body.matchCheck.problems.length, 1);
    assert.match(r.body.matchCheck.problems[0].reason, /isn't posted on any folio/);
    assert.equal(r.body.matchCheck.differenceCents, 1234);
    const alert = (await pg.query(`select title from notifications where title like 'Card batch % held%'`)).rows;
    assert.equal(alert.length, 1);
    const again = await call("POST", `/api/settlement/batches/${r.body.id}/release`, {}, owner);
    assert.equal(again.body.released, false, "still doesn't match");
    assert.equal((await call("POST", `/api/settlement/batches/${r.body.id}/release`, { force: true }, owner)).status, 400, "settling anyway needs a reason");
    const forced = await call("POST", `/api/settlement/batches/${r.body.id}/release`, { force: true, reason: "Posted by hand on the folio, checked with Shift4" }, owner);
    assert.equal(forced.body.released, true);
    const d = (await call("GET", `/api/settlement/batches/${r.body.id}`, undefined, owner)).body;
    assert.equal(d.status, "settled");
    assert.equal(d.matchCheck.settledAnyway, true);
    assert.equal((await pg.query(`select count(*)::int n from audit_log where action = 'settlement.batch_settled_anyway'`)).rows[0].n, 1);
  });

  it("records a processor difference without changing any payment", async () => {
    const before = (await pg.query(`select sum(amount_cents)::int s from payment_transactions`)).rows[0].s;
    const r = await call("POST", `/api/settlement/batches/${batch.id}/reconcile`, { processorTotalCents: batch.expectedTotalCents + 100, note: "Shift4 portal shows $1 more" }, owner);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "mismatch");
    assert.equal(r.body.processorDifference, 100);
    assert.equal((await pg.query(`select sum(amount_cents)::int s from payment_transactions`)).rows[0].s, before);
    const d = (await call("GET", `/api/settlement/batches/${batch.id}`, undefined, owner)).body;
    assert.equal(d.reconciliations.length, 1);
    assert.ok(d.exceptions.some((e: string) => /Processor total differs/.test(e)));
  });

  it("exports CSV and PDF", async () => {
    const csv = await call("GET", `/api/settlement/transactions?format=csv`, undefined, owner);
    assert.match(String(csv.body), /Processor ref/);
    const pdf = await call("GET", `/api/settlement/batches/${batch.id}?format=pdf`, undefined, owner);
    assert.ok(String(pdf.body).startsWith("%PDF"));
  });
});

describe("night audit report archive", () => {
  it("close day saves all 20 reports; re-archive adds a version", async () => {
    const r = await call("POST", "/api/night-audit/close-day", {}, owner);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const idx = (await call("GET", "/api/reports/audit-archive", undefined, owner)).body;
    assert.equal(idx[0].businessDate, BD);
    const [{ c }] = (await pg.query(`select count(*)::int c from report_archives where business_date = $1`, [BD])).rows;
    assert.equal(c, 20);
    const one = (await call("GET", `/api/reports/audit-archive/${BD}/managers`, undefined, owner)).body;
    assert.equal(one.archived.version, 1);
    assert.equal((await call("POST", `/api/reports/audit-archive/${BD}`, {}, owner)).body.version, 2);
    const pdf = await call("GET", `/api/reports/audit-archive/${BD}/managers?version=1&format=pdf`, undefined, owner);
    assert.ok(String(pdf.body).startsWith("%PDF"));
  });
});

describe("administration options", () => {
  it("accepted card brands are enforced", async () => {
    assert.equal((await call("PUT", "/api/admin-settings/creditCard", { acceptedBrands: ["VISA", "MC"] }, owner)).status, 200);
    const [{ id: res }] = (await pg.query(`select id from reservations where status = 'checked_in' limit 1`)).rows;
    const f = (await call("GET", `/api/reservations/${res}/folio`, undefined, owner)).body;
    const r = await call("POST", `/api/folios/${f.folio.id}/payments`, { method: "card", cardBrand: "AMEX", cardLast4: "0005", amountCents: 500, idempotencyKey: key() }, owner);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /doesn't accept AMEX/);
    assert.equal((await call("PUT", "/api/admin-settings/creditCard", { acceptedBrands: [] }, owner)).status, 400);
  });

  it("fiscal year start changes the managers report year-to-date", async () => {
    const { fiscalYearStart } = await import("../src/domain/adminSettings.js");
    assert.equal(fiscalYearStart("2026-10-01", 7), "2026-07-01");
    assert.equal(fiscalYearStart("2026-03-01", 7), "2025-07-01");
    assert.equal(fiscalYearStart("2026-03-01", 1), "2026-01-01");
    assert.equal((await call("PUT", "/api/admin-settings/fiscal", { yearStartMonth: 7 }, owner)).status, 200);
    const all = (await call("GET", "/api/admin-settings", undefined, owner)).body;
    assert.equal(all.fiscal.values.yearStartMonth, 7);
    assert.match(all.exchangeRates.usedBy, /Reference only/);
  });

  it("department codes: new fees allowed, built-in codes protected", async () => {
    const tc = (await call("GET", "/api/transaction-codes", undefined, owner)).body;
    const rev = tc.accounts.find((a: any) => a.type === "revenue");
    const cash = tc.accounts.find((a: any) => a.type === "asset");
    const made = await call("POST", "/api/transaction-codes", { code: "SNACK-BAR", name: "Snack bar", category: "fee", userPostable: true, defaultAmountCents: 500, isActive: true, debitAccountId: cash.id, creditAccountId: rev.id }, owner);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const room = tc.codes.find((c: any) => c.category === "room");
    assert.equal((await call("PATCH", `/api/transaction-codes/${room.id}`, { isActive: false }, owner)).status, 400);
    assert.equal((await call("PATCH", `/api/transaction-codes/${room.id}`, { name: "Room charge" }, owner)).status, 200);
    assert.equal((await call("GET", "/api/transaction-codes", undefined, desk)).status, 403);
  });

  it("CRS log says SHR isn't connected", async () => {
    const r = (await call("GET", "/api/crs/messages", undefined, owner)).body;
    assert.equal(r.connected, false);
  });
});

describe("require ID at check-in", () => {
  it("blocks check-in until an ID is approved, and walk-ins need a scan", async () => {
    const cfg = (await call("GET", "/api/interfaces", undefined, owner)).body.id_scan.settings;
    assert.equal((await call("PUT", "/api/interfaces/id_scan", { settings: { ...cfg, requireIdAtCheckIn: true } }, owner)).status, 200);
    const bd = (await call("GET", "/api/me", undefined, owner)).body.businessDate;
    const walk = { guest: { firstName: "No", lastName: "Id" }, arrivalDate: bd, departureDate: "2026-10-09", roomTypeId: types.QBSK, roomId: rooms["108"], adults: 1, children: 0, channel: "walk_in", checkInNow: true };
    const no = await call("POST", "/api/reservations", walk, owner);
    assert.equal(no.status, 409);
    assert.match(no.body.error, /requires an ID/);
    const scan = (await call("POST", "/api/id-scans", { source: "test", sample: 0 }, owner)).body;
    const ok = await call("POST", "/api/reservations", { ...walk, idScanId: scan.id }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const ap = await call("POST", `/api/id-scans/${scan.id}/approve`, { fields: scan.fields, reservationId: ok.body.id }, owner);
    assert.equal(ap.status, 200, JSON.stringify(ap.body));
    const [row] = (await pg.query(`select reservation_id from id_scans where id = $1`, [scan.id])).rows;
    assert.equal(row.reservation_id, ok.body.id);
    await call("PUT", "/api/interfaces/id_scan", { settings: { ...cfg, requireIdAtCheckIn: false } }, owner);
  });
});

describe("front desk extras", () => {
  it("prepare returns the filled-in document and its checkboxes for the front desk", async () => {
    const [{ id }] = (await pg.query(`select id from reservations where status = 'checked_in' limit 1`)).rows;
    const r = await call("GET", `/api/reservations/${id}/documents/prepare`, undefined, desk);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.checkboxes.length >= 3);
    assert.ok(r.body.checkboxes.every((c: any) => !c.label.includes("{{")));
    assert.match(r.body.html, /Registration Card/);
  });

  it("saving hotel details without a new logo keeps the logo", async () => {
    const logo = "data:image/png;base64," + Buffer.alloc(100, 1).toString("base64");
    assert.equal((await call("PUT", "/api/property/branding", { phone: "1", email: "a@b.co", website: "x", logoDataUrl: logo }, owner)).status, 200);
    assert.equal((await call("PUT", "/api/property/branding", { phone: "2", email: "a@b.co", website: "x", logoDataUrl: null }, owner)).status, 200);
    const b = (await call("GET", "/api/property/branding", undefined, owner)).body;
    assert.equal(b.phone, "2");
    assert.equal(b.logoDataUrl, logo);
  });

  it("a clerk can close a drawer within the shift-close tolerance", async () => {
    assert.equal((await call("PUT", "/api/admin-settings/shiftClose", { toleranceCents: 200, requireNoteForAnyDifference: false }, owner)).status, 200);
    assert.equal((await call("POST", "/api/cash-shift/open", { drawerName: "Front Desk 2", openingFloatCents: 10000 }, desk)).status, 200);
    const over = await call("POST", "/api/cash-shift/close", { countedCashCents: 10500 }, desk);
    assert.equal(over.status, 403);
    const ok = await call("POST", "/api/cash-shift/close", { countedCashCents: 10150 }, desk);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.varianceCents, 150);
  });
});

describe("ID photo retention", () => {
  it("deletes ID photos after the keep-until date, keeps the scan details", async () => {
    const png = "data:image/png;base64," + Buffer.alloc(300, 9).toString("base64");
    const scan = (await call("POST", "/api/id-scans", { source: "test", sample: 0, imageDataUrl: png }, owner)).body;
    assert.equal(scan.hasImage, true);
    assert.equal((await call("GET", `/api/id-scans/${scan.id}/image`, undefined, owner)).status, 200);
    const { purgeExpiredIdImages } = await import("../src/domain/idScan.js");
    const [{ retain_until }] = (await pg.query(`select sf.retain_until::text from secure_files sf join id_scans s on s.image_file_id = sf.id where s.id = $1`, [scan.id])).rows;
    assert.ok(retain_until);
    const n = await purgeExpiredIdImages(hotelDb, "2099-01-01");
    assert.ok(n >= 1);
    assert.equal((await call("GET", `/api/id-scans/${scan.id}/image`, undefined, owner)).status, 404);
    assert.equal((await call("GET", `/api/id-scans/${scan.id}`, undefined, owner)).body.fields.lastName, "Rivera");
  });
});

describe("phone photo of the ID barcode", () => {
  it("reads the PDF417 barcode from the back photo; unreadable photo can be retaken", async () => {
    const { readFileSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const { prepareZXingModule, writeBarcode } = await import("zxing-wasm/full");
    const { sampleAamva } = await import("../src/domain/aamva.js");
    const req = createRequire(import.meta.url);
    const w = readFileSync(req.resolve("zxing-wasm/full/zxing_full.wasm"));
    await prepareZXingModule({ overrides: { wasmBinary: w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength) as ArrayBuffer }, fireImmediately: true });
    const out: any = await writeBarcode(sampleAamva(0), { format: "PDF417", scale: 3 } as any);
    const back = "data:image/png;base64," + Buffer.from(await out.image.arrayBuffer()).toString("base64");

    const link = (await call("POST", "/api/capture-sessions", { purpose: "id_scan" }, owner)).body;
    const token = link.url.split("/capture/")[1];
    const blank = "data:image/png;base64," + Buffer.from(await out.image.arrayBuffer()).subarray(0, 60).toString("base64");
    const bad = await call("POST", `/api/public/capture/${token}/id`, { backImageDataUrl: blank });
    assert.equal(bad.status, 422);
    // Live viewfinder frame check: answers without using up the link.
    const miss = await call("POST", `/api/public/capture/${token}/decode`, { imageDataUrl: blank });
    assert.equal(miss.body.found, false);
    const hit = await call("POST", `/api/public/capture/${token}/decode`, { imageDataUrl: back });
    assert.equal(hit.body.found, true);
    assert.equal(hit.body.name, "Maria Elena Rivera");
    assert.equal(hit.body.docType, "Driver License");
    assert.equal(hit.body.summary.idLast4, "6789");
    assert.equal(hit.body.rotation, 0);
    const ok = await call("POST", `/api/public/capture/${token}/id`, { backImageDataUrl: back });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const st = (await call("GET", `/api/capture-sessions/${link.id}`, undefined, owner)).body;
    const scan = (await call("GET", `/api/id-scans/${st.resultId}`, undefined, owner)).body;
    assert.equal(scan.fields.lastName, "Rivera");
    assert.equal(scan.fields.expiresOn, "2029-04-12");
    assert.equal(scan.hasImage, false, "the back photo is only read, not kept");
  });
});

describe("guest identification settings", () => {
  let cfg: any;
  const setId = async (patch: object) => assert.equal((await call("PUT", "/api/interfaces/id_scan", { settings: { ...cfg, ...patch } }, owner)).status, 200);
  before(async () => { cfg = (await call("GET", "/api/interfaces", undefined, owner)).body.id_scan.settings; });

  it("has every option, all editable", () => {
    for (const k of ["enabled", "allowPhone", "allowCamera", "allowUsb", "storeIdImage", "storeFullIdNumber", "maskIdNumber", "phoneFrontPhoto"]) assert.equal(cfg[k], true, k);
    assert.equal(cfg.keepImagesDays, 90);
  });

  it("scanning off: only typed IDs; phone off: no phone links", async () => {
    const raw = sampleAamvaText();
    await setId({ enabled: false });
    assert.equal((await call("POST", "/api/id-scans", { source: "keyboard", raw }, desk)).status, 409);
    assert.equal((await call("POST", "/api/id-scans", { source: "manual", fields: { firstName: "Ann", lastName: "Lee" } }, desk)).status, 200);
    await setId({ allowPhone: false });
    assert.equal((await call("POST", "/api/capture-sessions", { purpose: "id_scan" }, desk)).status, 409);
    await setId({ allowUsb: false });
    assert.equal((await call("POST", "/api/id-scans", { source: "keyboard", raw }, desk)).status, 409);
    await setId({});
    assert.equal((await call("POST", "/api/id-scans", { source: "keyboard", raw }, desk)).status, 200);
  });

  it("other barcodes are refused for every way of scanning", async () => {
    const r = await call("POST", "/api/id-scans", { source: "keyboard", raw: "ANSI but not really\nhttps://example.com" }, desk);
    assert.equal(r.status, 422);
    assert.match(r.body.error, /isn't a driver's license/);
  });

  it("without store full ID number only the last 4 are kept", async () => {
    await setId({ storeFullIdNumber: false });
    const guestId = (await call("POST", "/api/guests", { firstName: "Pat", lastName: "Lowe" }, owner)).body.id;
    const scan = (await call("POST", "/api/id-scans", { source: "keyboard", raw: sampleAamvaText(), guestId }, owner)).body;
    const ok = await call("POST", `/api/id-scans/${scan.id}/approve`, { fields: scan.fields, acknowledgeWarnings: true, updateGuest: false }, owner);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const ids = (await call("GET", `/api/guests/${ok.body.guestId}/ids`, undefined, owner)).body.ids;
    assert.equal(ids[0].hasFullNumber, false);
    assert.equal(ids[0].numberLast4, "4321");
    assert.equal((await call("POST", `/api/guest-identifications/${ids[0].id}/reveal`, {}, owner)).status, 404);
    assert.equal((await call("GET", `/api/id-scans/${scan.id}`, undefined, owner)).body.fields.idNumber, null);
    await setId({});
  });

  it("mask ID number off shows full numbers to allowed staff only", async () => {
    await setId({ maskIdNumber: false });
    const guestId = (await call("POST", "/api/guests", { firstName: "Kim", lastName: "Moss" }, owner)).body.id;
    const scan = (await call("POST", "/api/id-scans", { source: "keyboard", raw: sampleAamvaText(), guestId }, owner)).body;
    const ok = (await call("POST", `/api/id-scans/${scan.id}/approve`, { fields: scan.fields, acknowledgeWarnings: true, updateGuest: false }, owner)).body;
    assert.equal((await call("GET", `/api/guests/${ok.guestId}/ids`, undefined, owner)).body.ids[0].number, "Z7654321");
    assert.equal((await call("GET", `/api/guests/${ok.guestId}/ids`, undefined, desk)).body.ids[0].number, null);
    await setId({});
  });

  it("ID photo: not kept when turned off; never delete keeps no end date", async () => {
    const png = "data:image/png;base64," + Buffer.alloc(300, 9).toString("base64");
    await setId({ storeIdImage: false });
    assert.equal((await call("POST", "/api/id-scans", { source: "test", sample: 0, imageDataUrl: png }, owner)).body.hasImage, false);
    await setId({ keepImagesDays: 0 });
    const kept = (await call("POST", "/api/id-scans", { source: "test", sample: 0, imageDataUrl: png }, owner)).body;
    assert.equal(kept.hasImage, true);
    const [row] = (await pg.query(`select sf.retain_until from secure_files sf join id_scans s on s.image_file_id = sf.id where s.id = $1`, [kept.id])).rows;
    assert.equal(row.retain_until, null);
    await setId({});
  });

  it("old setting of 0 days still means do not keep photos", async () => {
    await pg.query(`update interface_settings set settings = (settings - 'storeIdImage') || '{"keepImagesDays":0}'::jsonb where kind = 'id_scan'`);
    const now = (await call("GET", "/api/interfaces", undefined, owner)).body.id_scan.settings;
    assert.equal(now.storeIdImage, false);
    await setId({});
  });

  it("device test answers without any ID details; USB test checks the text", async () => {
    const { prepareZXingModule, writeBarcode } = await import("zxing-wasm/full");
    const { readFileSync } = await import("node:fs");
    const { createRequire } = await import("node:module");
    const w = readFileSync(createRequire(import.meta.url).resolve("zxing-wasm/full/zxing_full.wasm"));
    await prepareZXingModule({ overrides: { wasmBinary: w.buffer.slice(w.byteOffset, w.byteOffset + w.byteLength) as ArrayBuffer }, fireImmediately: true });
    const out: any = await writeBarcode(sampleAamvaText(), { format: "PDF417", scale: 3 } as any);
    const img = "data:image/png;base64," + Buffer.from(await out.image.arrayBuffer()).toString("base64");
    const t = (await call("POST", "/api/id-scans/decode", { imageDataUrl: img, test: true }, owner)).body;
    assert.equal(t.found, true);
    assert.equal(t.docType, "Driver License");
    assert.equal(t.raw, undefined);
    assert.equal(t.name, undefined);
    assert.equal(t.summary, undefined);
    const full = (await call("POST", "/api/id-scans/decode", { imageDataUrl: img }, desk)).body;
    assert.equal(full.summary.name, "Jo Ann Test");
    assert.equal((await call("POST", "/api/id-scans/test-read", { raw: sampleAamvaText() }, owner)).body.ok, true);
    assert.equal((await call("POST", "/api/id-scans/test-read", { raw: "hello" }, owner)).body.ok, false);
    assert.equal((await call("POST", "/api/id-scans/test-read", { raw: "hello" }, desk)).status, 403);
  });

  it("the desk hears when the phone connects; how the barcode was read is kept without ID details", async () => {
    const link = (await call("POST", "/api/capture-sessions", { purpose: "id_scan" }, desk)).body;
    const token = link.url.split("/capture/")[1];
    assert.equal((await call("GET", `/api/capture-sessions/${link.id}`, undefined, desk)).body.phase, null);
    const info = (await call("GET", `/api/public/capture/${token}`)).body;
    assert.equal(info.photo, "front");
    assert.equal((await call("GET", `/api/capture-sessions/${link.id}`, undefined, desk)).body.phase, "connected");
    const scanInfo = { rotation: 90, preprocessing: "STRETCH_150", orientation: "VERTICAL", ms: 640, frames: 12, confirmedReads: 2 };
    assert.equal((await call("POST", `/api/public/capture/${token}/id`, { raw: sampleAamvaText(), scanInfo })).status, 200);
    const st = (await call("GET", `/api/capture-sessions/${link.id}`, undefined, desk)).body;
    assert.equal(st.status, "used");
    const [a] = (await pg.query(`select after from audit_log where action = 'id_scan.created' and subject_id = $1`, [st.resultId])).rows;
    assert.deepEqual(a.after.scanInfo, scanInfo);
    assert.doesNotMatch(JSON.stringify(a.after), /Jo Ann|Z7654321|1990/);
  });
});

describe("live updates to the desk", () => {
  it("pushes connected, scanning and received as they happen", async () => {
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const link = (await call("POST", "/api/capture-sessions", { purpose: "id_scan" }, desk)).body;
      const token = link.url.split("/capture/")[1];
      const ctrl = new AbortController();
      const res = await fetch(`${address}/api/capture-sessions/${link.id}/events`, { headers: { cookie: desk }, signal: ctrl.signal });
      assert.equal(res.headers.get("content-type"), "text/event-stream");
      const reader = res.body!.getReader();
      const seen: any[] = [];
      let buf = "";
      const next = async () => {
        while (!buf.includes("\n\n")) buf += new TextDecoder().decode((await reader.read()).value);
        const i = buf.indexOf("\n\n"), chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        if (chunk.startsWith("data: ")) seen.push(JSON.parse(chunk.slice(6)));
        return seen.at(-1);
      };
      assert.equal((await next()).phase, null);
      await call("GET", `/api/public/capture/${token}`);
      assert.equal((await next()).phase, "connected");
      await call("POST", `/api/public/capture/${token}/id`, { raw: sampleAamvaText() });
      const last = await next();
      assert.equal(last.status, "used");
      assert.ok(last.resultId);
      ctrl.abort();
    } finally { await app.close(); }
  });
});

/** A fictional license that isn't one of the built-in samples. */
function sampleAamvaText() {
  return ["@", "\x1e", "ANSI 636030090002DL00410278ZM03190008DLDAQZ7654321", "DCSTEST", "DACJO", "DADANN", "DBB05061990", "DBA05062031", "DBD05062023", "DAJMO", "DAIST LOUIS", "DAK631010000", "DCGUSA"].join("\n");
}
