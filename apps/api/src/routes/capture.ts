/**
 * ID scanning (scanner at the station, test scanner, or phone) and the
 * secure phone links used for ID capture and guest signatures.
 *
 * Phone links: /#/capture/<token>. The token is random (32 bytes), stored
 * only as a hash, works once, and expires after a few minutes. The phone
 * can only send an ID or a signature into that one check-in session.
 */
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { lanAddresses } from "../tls.js";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import QRCode from "qrcode";
import * as s from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, sha256, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { sampleAamva, validateAamva } from "../domain/aamva.js";
import { createIdScan, last4, parseDataUrl, readSecureFile, recordApprovedId, scanFieldsFrom, scanWarnings } from "../domain/idScan.js";
import { decodeIdBarcode, readIdBarcode, type DecodeHit, type DecodeMiss } from "../domain/barcode.js";
import { interfaceConfig } from "../domain/interfaces.js";
import { fill, renderDocumentHtml, reservationData, type DocSnapshot } from "../domain/documents.js";
import { logDevice, stationDevice } from "./devices.js";
import { signDocument, templateWithVersion } from "./documents.js";

const Id = z.object({ id: z.uuid() });
export const Fields = z.object({
  firstName: z.string().max(60).nullable(), middleName: z.string().max(60).nullable(), lastName: z.string().max(60).nullable(),
  dateOfBirth: z.iso.date().nullable(), address: z.string().max(200).nullable(), city: z.string().max(80).nullable(),
  region: z.string().max(40).nullable(), postalCode: z.string().max(20).nullable(), country: z.string().max(40).nullable(),
  idType: z.string().max(20).nullable(), idNumber: z.string().max(40).nullable(), issuingRegion: z.string().max(40).nullable(),
  issuedOn: z.iso.date().nullable(), expiresOn: z.iso.date().nullable(), sex: z.string().max(2).nullable(),
}).partial();
export const Image = z.string().regex(/^data:image\/(png|jpeg|webp);base64,/, "PNG or JPEG image").max(6_000_000);
/** How a barcode was read (no ID details): kept in the change history for troubleshooting. */
const ScanInfo = z.object({
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
  preprocessing: z.enum(["ORIGINAL", "SHARPEN", "STRETCH_150", "STRETCH_125", "PHONE_READER"]).optional(),
  orientation: z.enum(["HORIZONTAL", "VERTICAL", "UNKNOWN"]).optional(),
  ms: z.number().int().min(0).max(600_000).optional(),
  frames: z.number().int().min(0).max(10_000).optional(),
  confirmedReads: z.number().int().min(0).max(100).optional(),
}).optional();

/**
 * Live status of phone links for the front desk screen (pushed, no refresh):
 * "connected" when the phone opens the link, "scanning" once frames arrive,
 * then the saved status. In memory only; nothing about the ID itself.
 */
const live = new EventEmitter();
live.setMaxListeners(0);
const phases = new Map<string, "connected" | "scanning">();
const notify = (sessionId: string) => live.emit(sessionId);
function setPhase(sessionId: string, phase: "connected" | "scanning") {
  if (phases.get(sessionId) === phase) return;
  if (phases.size > 1000) phases.clear();
  phases.set(sessionId, phase);
  notify(sessionId);
}

/** A camera frame to read, or text the device's own barcode reader already read (checked the same way). */
const DecodeBody = z.object({ imageDataUrl: Image.optional(), raw: z.string().max(4000).optional() })
  .refine((b) => !!b.imageDataUrl !== !!b.raw, "Send a picture or barcode text");
async function decodeFrame(b: { imageDataUrl?: string | undefined; raw?: string | undefined }): Promise<DecodeHit | DecodeMiss> {
  if (b.raw) return { text: b.raw, rotation: 0, preprocessing: "ORIGINAL", orientation: "UNKNOWN", ms: 0 };
  return decodeIdBarcode(parseDataUrl(b.imageDataUrl!).bytes)
    .catch((): DecodeMiss => ({ text: null, ms: 0, hint: { barcodeSeen: false, orientation: "UNKNOWN", size: null, dark: false } }));
}

/** What the phone or desk camera gets back for one frame. Details only when asked for (not on the device test page). */
function decodeReply(r: DecodeHit | DecodeMiss, withDetails: boolean) {
  if (r.text === null) return { found: false, hint: r.hint, ms: r.ms };
  const how = { rotation: r.rotation, preprocessing: r.preprocessing, orientation: r.orientation, ms: r.ms };
  const v = validateAamva(r.text);
  // A barcode was read, but it isn't a license or ID card (boarding pass, shipping label…).
  if (!v.ok) return { found: false, notLicense: true, ...how };
  const f = v.fields;
  const docType = f.idType === "STATEID" ? "State ID" : "Driver License";
  // Test page: a one-way fingerprint lets the camera confirm two matching reads without seeing the ID.
  if (!withDetails) return { found: true, fingerprint: sha256(r.text).slice(0, 16), docType, jurisdiction: f.issuingRegion, fieldsRead: Object.values(f).filter(Boolean).length, ...how };
  const name = [f.firstName, f.middleName, f.lastName].filter(Boolean).join(" ");
  return {
    found: true, raw: r.text, name, expiresOn: f.expiresOn, docType, jurisdiction: f.issuingRegion, ...how,
    summary: { name, dateOfBirth: f.dateOfBirth, address: f.address, city: f.city, region: f.region, postalCode: f.postalCode, idLast4: last4(f.idNumber), expiresOn: f.expiresOn },
  };
}

export const captureRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const today = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectId: string, after: unknown) =>
    ({ propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "id_scan", subjectId, after, ipAddress: req.ip });

  /** The scan as staff see it for review. The full ID number is only for staff allowed to see ID details. */
  async function scanView(auth: AuthContext, id: string) {
    const [row] = await db.select({ scan: s.idScans, by: s.users.displayName }).from(s.idScans).leftJoin(s.users, eq(s.users.id, s.idScans.scannedBy))
      .where(and(eq(s.idScans.id, id), eq(s.idScans.propertyId, auth.propertyId)));
    if (!row) throw new HttpError(404, "Scan not found");
    const fields = JSON.parse(ctx.secrets.open(row.scan.fieldsEnc));
    const cfg = await interfaceConfig(db, auth.propertyId, "id_scan");
    let excludeGuest = row.scan.guestId;
    if (!excludeGuest && row.scan.reservationId) {
      const [r] = await db.select({ g: s.reservations.primaryGuestId }).from(s.reservations).where(eq(s.reservations.id, row.scan.reservationId));
      excludeGuest = r?.g ?? null;
    }
    const warnings = await scanWarnings(db, auth.propertyId, fields, await today(auth.propertyId), cfg.settings.minimumAge, excludeGuest);
    const full = auth.permissions.has("guest.id_view");
    const { fieldsEnc: _enc, ...safe } = row.scan;
    return {
      ...safe, scannedByName: row.by, hasImage: !!row.scan.imageFileId, canSeeFullId: full, warnings,
      fields: { ...fields, idNumber: full ? fields.idNumber : fields.idNumber ? `••••${last4(fields.idNumber)}` : null },
    };
  }

  // ---------------------------------------------------------------- Scans from a station
  app.post("/id-scans", { preHandler: can("guest.id_scan"), bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      source: z.enum(["keyboard", "camera", "test", "manual"]),
      raw: z.string().max(4000).optional(),
      scanInfo: ScanInfo,
      fields: Fields.optional(),
      imageDataUrl: Image.optional(),
      sample: z.number().int().min(0).max(10).optional(),
      reservationId: z.uuid().nullable().optional(),
      guestId: z.uuid().nullable().optional(),
      stationId: z.uuid().nullable().optional(),
    }).parse(req.body);
    const cfg = await interfaceConfig(db, auth.propertyId, "id_scan");
    if (b.source !== "manual" && b.source !== "test") {
      if (!cfg.settings.enabled) throw new HttpError(409, "ID scanning is turned off (Administration → ID Scanning). Type the details instead.");
      if (b.source === "keyboard" && !cfg.settings.allowUsb) throw new HttpError(409, "USB ID scanners are turned off in ID Scanning settings.");
      if (b.source === "camera" && !cfg.settings.allowCamera) throw new HttpError(409, "Workstation cameras are turned off in ID Scanning settings.");
    }
    const scanner = b.source === "camera" ? null : await stationDevice(db, auth.propertyId, b.stationId, "id_scanner");
    if (b.source === "test" && scanner && scanner.adapter !== "test") throw new HttpError(409, "This station's scanner is a real device. Use it, or switch the station to a test scanner.");
    const raw = b.source === "test" ? sampleAamva(b.sample ?? 0) : b.raw;
    if ((b.source === "keyboard" || b.source === "camera") && !raw) throw new HttpError(400, "No barcode text was received from the scanner.");
    // Same check for every way of scanning: other barcodes must not become a guest.
    if (raw && b.source !== "test" && !validateAamva(raw).ok) throw new HttpError(422, "That barcode isn't a driver's license or state ID. Scan the barcode on the back of the ID, or type the details.");
    const fields = scanFieldsFrom({ raw: raw ?? null, fields: b.fields as any });
    if (!fields.lastName && !fields.firstName && !fields.idNumber) throw new HttpError(400, "Nothing could be read from that scan. Scan the barcode on the back of the ID again.");
    const bd = await today(auth.propertyId);
    const scan = await db.transaction(async (tx) => {
      const row = await createIdScan(tx, ctx.secrets, {
        propertyId: auth.propertyId, source: b.source, fields, imageDataUrl: b.imageDataUrl ?? null, reservationId: b.reservationId ?? null, guestId: b.guestId ?? null,
        stationId: b.stationId ?? null, deviceId: scanner?.id ?? null, testMode: b.source === "test", userId: auth.user.id,
        storeIdImage: cfg.settings.storeIdImage, keepImagesDays: cfg.settings.keepImagesDays, today: bd,
      });
      if (scanner) {
        await logDevice(tx, { propertyId: auth.propertyId, deviceId: scanner.id, stationId: b.stationId, event: "scan", message: `${b.source === "test" ? "Test scan" : "Scan received"}: ${fields.lastName ?? ""}, ${fields.firstName ?? ""}`, userId: auth.user.id });
        await tx.update(s.devices).set({ lastCheckedAt: new Date() }).where(eq(s.devices.id, scanner.id));
      }
      await writeAudit(tx, audit(auth, req, "id_scan.created", row.id, { source: b.source, reservationId: b.reservationId ?? null, idType: fields.idType, issuingRegion: fields.issuingRegion, last4: last4(fields.idNumber), testMode: b.source === "test", scanInfo: b.scanInfo ?? null }));
      return row;
    });
    return scanView(auth, scan.id);
  });

  /**
   * This computer's camera: one frame, is the barcode readable? Nothing is
   * stored. test: true (Devices → Test ID scanner) answers without any ID
   * details, only whether it worked and how it was read.
   */
  app.post("/id-scans/decode", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const b = DecodeBody.extend({ test: z.boolean().default(false) }).parse(req.body);
    const ok = auth.permissions.has("guest.id_scan") || (b.test && auth.permissions.has("settings.devices"));
    if (!ok) throw new HttpError(403, "You don't have permission to do that");
    return decodeReply(await decodeFrame(b), !b.test);
  });

  /**
   * Test a USB (keyboard) scanner: runs the text through the same checks as
   * a real scan and answers only pass/fail. Nothing is saved except "last
   * scan" on the device.
   */
  app.post("/id-scans/test-read", { preHandler: can("settings.devices") }, async (req) => {
    const auth = requireAuth(req);
    const b = z.object({ raw: z.string().max(4000), deviceId: z.uuid().nullable().optional() }).parse(req.body);
    const v = validateAamva(b.raw);
    const looksAnsi = /ANSI ?\d{6}|AAMVA/.test(b.raw);
    const fieldsRead = Object.values(v.fields).filter(Boolean).length;
    if (b.deviceId) {
      const [d] = await db.select().from(s.devices).where(and(eq(s.devices.id, b.deviceId), eq(s.devices.propertyId, auth.propertyId)));
      if (d) await db.transaction(async (tx) => {
        await logDevice(tx, { propertyId: auth.propertyId, deviceId: d.id, stationId: d.stationId, event: v.ok ? "test" : "error", message: v.ok ? "Test scan: ID barcode read and checked" : "Test scan: not a license barcode", userId: auth.user.id });
        if (v.ok) await tx.update(s.devices).set({ lastCheckedAt: new Date() }).where(eq(s.devices.id, d.id));
      });
    }
    return { ok: v.ok, aamvaHeader: looksAnsi, fieldsRead, docType: v.ok ? (v.fields.idType === "STATEID" ? "State ID" : "Driver License") : null, jurisdiction: v.ok ? v.fields.issuingRegion : null };
  });

  /** Which ways of scanning this hotel allows (ID Scanning settings). */
  app.get("/id-scans/options", { preHandler: can("guest.id_scan") }, async (req) => {
    const auth = requireAuth(req);
    const c = (await interfaceConfig(db, auth.propertyId, "id_scan")).settings;
    return { enabled: c.enabled, phone: c.enabled && c.allowPhone, camera: c.enabled && c.allowCamera, usb: c.enabled && c.allowUsb, storeIdImage: c.storeIdImage };
  });

  app.get("/id-scans/:id", { preHandler: can("guest.id_scan") }, async (req) => {
    const auth = requireAuth(req);
    return scanView(auth, Id.parse(req.params).id);
  });

  /** The ID photo. Only for staff allowed to see ID details; every view is recorded. */
  app.get("/id-scans/:id/image", { preHandler: can("guest.id_view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [scan] = await db.select().from(s.idScans).where(and(eq(s.idScans.id, id), eq(s.idScans.propertyId, auth.propertyId)));
    if (!scan?.imageFileId) throw new HttpError(404, "No image for this scan");
    const f = await readSecureFile(db, ctx.secrets, auth.propertyId, scan.imageFileId);
    if (!f) throw new HttpError(404, "Image no longer kept");
    await db.transaction((tx) => writeAudit(tx, audit(auth, req, "id_scan.image_viewed", id, { guestId: scan.guestId })));
    return reply.type(f.contentType).header("cache-control", "no-store").send(f.bytes);
  });

  /**
   * Approve: save the reviewed details to the guest and keep the ID
   * (full number encrypted). "stop" warnings (expired, under age, do not
   * rent) need acknowledgeWarnings.
   */
  app.post("/id-scans/:id/approve", { preHandler: can("guest.id_scan") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const b = z.object({
      fields: Fields, guestId: z.uuid().nullable().optional(), acknowledgeWarnings: z.boolean().default(false), updateGuest: z.boolean().default(true),
      /** A walk-in scanned before the reservation existed: link it now. */
      reservationId: z.uuid().nullable().optional(),
    }).parse(req.body);
    const [scan] = await db.select().from(s.idScans).where(and(eq(s.idScans.id, id), eq(s.idScans.propertyId, auth.propertyId)));
    if (!scan) throw new HttpError(404, "Scan not found");
    if (scan.status !== "pending_review") throw new HttpError(409, `This scan was already ${scan.status === "approved" ? "approved" : "rejected"}.`);
    const stored = JSON.parse(ctx.secrets.open(scan.fieldsEnc));
    // Staff without ID-detail access see a masked number; keep the scanned one unless they typed a new one.
    const edited = { ...b.fields };
    if (edited.idNumber?.startsWith("••")) delete edited.idNumber;
    const fields = { ...stored, ...edited };
    let guestId = b.guestId ?? scan.guestId;
    const reservationId = scan.reservationId ?? b.reservationId ?? null;
    if (!guestId && reservationId) {
      const [r] = await db.select({ g: s.reservations.primaryGuestId }).from(s.reservations).where(and(eq(s.reservations.id, reservationId), eq(s.reservations.propertyId, auth.propertyId)));
      guestId = r?.g ?? null;
    }
    if (!guestId) throw new HttpError(400, "Choose the guest this ID belongs to.");
    const [guest] = await db.select().from(s.guests).where(and(eq(s.guests.id, guestId), eq(s.guests.propertyId, auth.propertyId)));
    if (!guest) throw new HttpError(404, "Guest not found");
    const cfg = await interfaceConfig(db, auth.propertyId, "id_scan");
    const bd = await today(auth.propertyId);
    const warnings = await scanWarnings(db, auth.propertyId, fields, bd, cfg.settings.minimumAge, guestId);
    const stops = warnings.filter((w) => w.severity === "stop");
    if (stops.length && !b.acknowledgeWarnings) throw new HttpError(409, `Check before approving: ${stops.map((w) => w.message).join(" ")}`);
    return db.transaction(async (tx) => {
      const changes: Record<string, unknown> = {};
      if (b.updateGuest) {
        const map: Record<string, unknown> = {
          firstName: fields.firstName, lastName: fields.lastName, dateOfBirth: fields.dateOfBirth, address: fields.address, city: fields.city,
          region: fields.region, postalCode: fields.postalCode, country: fields.country, idType: fields.idType, idLast4: last4(fields.idNumber),
        };
        for (const [k, v] of Object.entries(map)) if (v && (guest as any)[k] !== v) changes[k] = v;
        if (Object.keys(changes).length) await tx.update(s.guests).set({ ...changes, updatedAt: new Date() }).where(eq(s.guests.id, guestId!));
      }
      // "Store full ID number" off: keep only the last 4, here and in the scan.
      await recordApprovedId(tx, ctx.secrets, { scanId: id, guestId: guestId!, reservationId, fields, keepFullNumber: cfg.settings.storeFullIdNumber, warnings, userId: auth.user.id, today: bd });
      await writeAudit(tx, audit(auth, req, "id_scan.approved", id, {
        guestId, fieldsChanged: Object.keys(changes), idType: fields.idType, issuingRegion: fields.issuingRegion, last4: last4(fields.idNumber), expiresOn: fields.expiresOn,
        warningsAcknowledged: stops.map((w) => w.code), testMode: scan.testMode,
      }));
      return { ok: true, guestId, fieldsChanged: Object.keys(changes) };
    });
  });

  app.post("/id-scans/:id/reject", { preHandler: can("guest.id_scan") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(2).max(200) }).parse(req.body);
    return db.transaction(async (tx) => {
      const [row] = await tx.update(s.idScans).set({ status: "rejected", rejectReason: reason, reviewedBy: auth.user.id, reviewedAt: new Date() })
        .where(and(eq(s.idScans.id, id), eq(s.idScans.propertyId, auth.propertyId), eq(s.idScans.status, "pending_review"))).returning();
      if (!row) throw new HttpError(409, "This scan can't be rejected (not found or already reviewed).");
      await writeAudit(tx, audit(auth, req, "id_scan.rejected", id, { reason }));
      return { ok: true };
    });
  });

  /**
   * IDs on file for a guest. Numbers are masked (••••1234); staff allowed to
   * see ID details press Reveal, which is recorded. With "Mask ID number"
   * off, those staff see full numbers straight away (still recorded).
   */
  app.get("/guests/:id/ids", { preHandler: can("guest.view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [g] = await db.select({ id: s.guests.id }).from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
    if (!g) throw new HttpError(404, "Guest not found");
    const cfg = await interfaceConfig(db, auth.propertyId, "id_scan");
    const allowed = auth.permissions.has("guest.id_view");
    const showFull = allowed && !cfg.settings.maskIdNumber;
    const rows = await db.select({ i: s.guestIdentifications, by: s.users.displayName, scan: s.idScans, station: s.stations.name }).from(s.guestIdentifications)
      .leftJoin(s.users, eq(s.users.id, s.guestIdentifications.verifiedBy)).leftJoin(s.idScans, eq(s.idScans.id, s.guestIdentifications.idScanId))
      .leftJoin(s.stations, eq(s.stations.id, s.idScans.stationId))
      .where(eq(s.guestIdentifications.guestId, id)).orderBy(desc(s.guestIdentifications.createdAt));
    if (showFull && rows.some((r) => r.i.numberEnc)) await db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "guest.id_details_viewed", subjectType: "guest", subjectId: id, after: { count: rows.length }, ipAddress: req.ip }));
    return {
      canSeeFullId: allowed, canViewImages: allowed,
      ids: rows.map((r) => ({
        id: r.i.id, idType: r.i.idType, issuingRegion: r.i.issuingRegion, numberLast4: r.i.numberLast4, expiresOn: r.i.expiresOn, verifiedAt: r.i.verifiedAt, verifiedBy: r.by,
        number: showFull && r.i.numberEnc ? ctx.secrets.open(r.i.numberEnc) : null, hasFullNumber: !!r.i.numberEnc,
        scanId: r.i.idScanId, source: r.scan?.source ?? null, testMode: r.scan?.testMode ?? false,
        hasImage: !!r.scan?.imageFileId, capturedAt: r.scan?.createdAt ?? null, station: r.station ?? null,
      })),
    };
  });

  /** Full ID number, for staff allowed to see ID details. Every reveal is recorded. */
  app.post("/guest-identifications/:id/reveal", { preHandler: can("guest.id_view") }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const [row] = await db.select({ i: s.guestIdentifications }).from(s.guestIdentifications).innerJoin(s.guests, eq(s.guests.id, s.guestIdentifications.guestId))
      .where(and(eq(s.guestIdentifications.id, id), eq(s.guests.propertyId, auth.propertyId)));
    if (!row) throw new HttpError(404, "ID not found");
    if (!row.i.numberEnc) throw new HttpError(404, "Only the last 4 digits were kept for this ID.");
    await db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "guest.id_viewed", subjectType: "guest", subjectId: row.i.guestId, after: { identificationId: id, last4: row.i.numberLast4 }, ipAddress: req.ip }));
    return { number: ctx.secrets.open(row.i.numberEnc) };
  });

  // ---------------------------------------------------------------- Secure phone links
  /**
   * The address a phone should open. PUBLIC_URL wins; otherwise, when staff
   * browse on "localhost" but the server listens on the network, use this
   * PC's Wi-Fi/LAN address so the QR code works from a phone.
   */
  const publicBase = (req: FastifyRequest) => {
    if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
    const host = String(req.headers.host ?? "");
    const [name, port] = host.split(":");
    if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(name ?? "") && process.env.HOST === "0.0.0.0") {
      const lan = lanAddresses()[0];
      if (lan) return `${req.protocol}://${lan}${port ? `:${port}` : ""}`;
    }
    return `${req.protocol}://${host}`;
  };

  app.post("/capture-sessions", async (req) => {
    const auth = requireAuth(req);
    const b = z.object({
      purpose: z.enum(["id_scan", "signature"]),
      reservationId: z.uuid().nullable().optional(),
      guestId: z.uuid().nullable().optional(),
      stationId: z.uuid().nullable().optional(),
      templateId: z.uuid().optional(),
      signerName: z.string().trim().max(120).optional(),
    }).parse(req.body);
    const perm = b.purpose === "id_scan" ? "guest.id_scan" : "document.sign";
    if (!auth.permissions.has(perm)) throw new HttpError(403, "You don't have permission to do that");
    if (b.purpose === "id_scan") {
      const idc = await interfaceConfig(db, auth.propertyId, "id_scan");
      if (!idc.settings.enabled || !idc.settings.allowPhone) throw new HttpError(409, "Phone ID scanning is turned off in ID Scanning settings.");
    }
    if (b.purpose === "signature") {
      if (!b.reservationId || !b.templateId) throw new HttpError(400, "Choose the reservation and document to sign");
      const sig = await interfaceConfig(db, auth.propertyId, "signatures");
      if (!sig.settings.allowPhoneSigning) throw new HttpError(409, "Phone signing is turned off in Electronic Signatures settings.");
      await templateWithVersion(db, auth.propertyId, b.templateId);
    }
    if (b.reservationId) {
      const [r] = await db.select({ id: s.reservations.id }).from(s.reservations).where(and(eq(s.reservations.id, b.reservationId), eq(s.reservations.propertyId, auth.propertyId)));
      if (!r) throw new HttpError(404, "Reservation not found");
    }
    const minutes = b.purpose === "id_scan" ? (await interfaceConfig(db, auth.propertyId, "id_scan")).settings.phoneLinkMinutes : (await interfaceConfig(db, auth.propertyId, "signatures")).settings.phoneLinkMinutes;
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + minutes * 60_000);
    const [row] = await db.insert(s.captureSessions).values({
      propertyId: auth.propertyId, purpose: b.purpose, tokenHash: sha256(token), reservationId: b.reservationId ?? null, guestId: b.guestId ?? null,
      stationId: b.stationId ?? null, details: { templateId: b.templateId ?? null, signerName: b.signerName ?? null }, expiresAt, createdBy: auth.user.id,
    }).returning();
    await db.transaction((tx) => writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "capture_link.created", subjectType: "capture_session", subjectId: row!.id, after: { purpose: b.purpose, reservationId: b.reservationId ?? null, expiresAt }, ipAddress: req.ip }));
    const base = publicBase(req);
    const url = `${base}/#/capture/${token}`;
    return {
      id: row!.id, url, expiresAt,
      qrSvg: await QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M" }),
      reachable: !/\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(base),
    };
  });

  async function sessionStatus(propertyId: string, id: string) {
    const [row] = await db.select().from(s.captureSessions).where(and(eq(s.captureSessions.id, id), eq(s.captureSessions.propertyId, propertyId)));
    if (!row) throw new HttpError(404, "Link not found");
    const status = row.status === "waiting" && row.expiresAt < new Date() ? "expired" : row.status;
    return { id: row.id, purpose: row.purpose, status, resultId: row.resultId, expiresAt: row.expiresAt, phase: status === "waiting" ? phases.get(row.id) ?? null : null };
  }

  app.get("/capture-sessions/:id", async (req) => {
    const auth = requireAuth(req);
    return sessionStatus(auth.propertyId, Id.parse(req.params).id);
  });

  /** Server-sent events: the desk screen hears the moment the phone connects, scans and sends. */
  app.get("/capture-sessions/:id/events", async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    const first = await sessionStatus(auth.propertyId, id);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const send = (x: unknown) => res.write(`data: ${JSON.stringify(x)}\n\n`);
    send(first);
    const onChange = () => { sessionStatus(auth.propertyId, id).then(send).catch(() => {}); };
    live.on(id, onChange);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.raw.on("close", () => { clearInterval(ping); live.off(id, onChange); });
  });

  app.post("/capture-sessions/:id/cancel", async (req) => {
    const auth = requireAuth(req);
    const { id } = Id.parse(req.params);
    await db.update(s.captureSessions).set({ status: "cancelled" }).where(and(eq(s.captureSessions.id, id), eq(s.captureSessions.propertyId, auth.propertyId), eq(s.captureSessions.status, "waiting")));
    phases.delete(id);
    notify(id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Public (the phone): token only, no sign-in
  async function session(token: string, purpose?: string) {
    if (!/^[\w-]{40,50}$/.test(token)) throw new HttpError(404, "This link isn't valid.");
    const [row] = await db.select().from(s.captureSessions).where(eq(s.captureSessions.tokenHash, sha256(token)));
    if (!row || (purpose && row.purpose !== purpose)) throw new HttpError(404, "This link isn't valid.");
    if (row.status !== "waiting") throw new HttpError(410, row.status === "cancelled" ? "The front desk cancelled this link." : "This link was already used.");
    if (row.expiresAt < new Date()) throw new HttpError(410, "This link has expired. Ask the front desk for a new one.");
    return row;
  }

  app.get("/public/capture/:token", async (req) => {
    const { token } = z.object({ token: z.string() }).parse(req.params);
    const row = await session(token);
    const [p] = await db.select({ name: s.properties.name }).from(s.properties).where(eq(s.properties.id, row.propertyId));
    const out: Record<string, unknown> = { purpose: row.purpose, hotel: p!.name, expiresAt: row.expiresAt };
    if (row.purpose === "id_scan") {
      const c = (await interfaceConfig(db, row.propertyId, "id_scan")).settings;
      // What the phone should photograph after the barcode: the front, the back (as read), or nothing.
      out.photo = !c.storeIdImage ? "none" : c.phoneFrontPhoto ? "front" : "back";
      setPhase(row.id, "connected");
    }
    if (row.purpose === "signature") {
      const d = row.details as { templateId: string; signerName: string | null };
      const { t, v, content } = await templateWithVersion(db, row.propertyId, d.templateId);
      const data = await reservationData(db, row.propertyId, row.reservationId!, null);
      const snap: DocSnapshot = { ...data, content, title: content.title, answers: {}, signerName: null, employee: null, signedAt: null, testMode: false, templateVersion: v.version };
      out.document = {
        name: t.name, html: renderDocumentHtml(snap), signerName: d.signerName ?? data.values["guest.name"],
        checkboxes: content.blocks.filter((b) => b.type === "checkbox").map((b: any) => ({ id: b.id, label: fill(b.label, data.values), required: b.required })),
      };
    }
    return out;
  });

  app.post("/public/capture/:token/id", { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const { token } = z.object({ token: z.string() }).parse(req.params);
    const b = z.object({
      raw: z.string().max(4000).optional(), fields: Fields.optional(), imageDataUrl: Image.optional(),
      /** Photo of the back: only used to read the barcode, never stored. */
      backImageDataUrl: Image.optional(),
      scanInfo: ScanInfo,
    }).parse(req.body);
    const row = await session(token, "id_scan");
    let raw = b.raw ?? null;
    if (raw && !validateAamva(raw).ok) throw new HttpError(422, "That barcode isn't a driver's license or state ID. Scan the back of the ID again, or type the details.");
    if (!raw && b.backImageDataUrl) {
      raw = await readIdBarcode(parseDataUrl(b.backImageDataUrl).bytes).catch(() => null);
      // Don't use up the link: let the phone retake the photo.
      if (!raw && !b.fields) throw new HttpError(422, "Couldn't read the barcode on the back. Retake the photo closer, flat, in good light and in focus (the barcode should fill most of the picture), or type the details.");
    }
    const fields = scanFieldsFrom({ raw, fields: b.fields as any });
    if (!fields.lastName && !fields.firstName && !fields.idNumber && !b.imageDataUrl) throw new HttpError(400, "Nothing was captured. Scan the barcode or take a photo of the ID.");
    const cfg = await interfaceConfig(db, row.propertyId, "id_scan");
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, row.propertyId));
    const bd = await businessDate(ctx, row.propertyId, p!.tz);
    await db.transaction(async (tx) => {
      // Claim the link first so two submissions can't both succeed.
      const [claimed] = await tx.update(s.captureSessions).set({ status: "used", usedAt: new Date() }).where(and(eq(s.captureSessions.id, row.id), eq(s.captureSessions.status, "waiting"))).returning();
      if (!claimed) throw new HttpError(410, "This link was already used.");
      const scan = await createIdScan(tx, ctx.secrets, {
        propertyId: row.propertyId, source: "phone", fields, imageDataUrl: b.imageDataUrl ?? null, reservationId: row.reservationId, guestId: row.guestId,
        stationId: row.stationId, captureSessionId: row.id, testMode: false, userId: row.createdBy,
        storeIdImage: cfg.settings.storeIdImage, keepImagesDays: cfg.settings.keepImagesDays, today: bd,
      });
      await tx.update(s.captureSessions).set({ resultId: scan.id }).where(eq(s.captureSessions.id, row.id));
      await writeAudit(tx, { propertyId: row.propertyId, actorUserId: row.createdBy, actorSystem: "phone_link", action: "id_scan.created", subjectType: "id_scan", subjectId: scan.id, after: { source: "phone", reservationId: row.reservationId, hasImage: !!b.imageDataUrl, last4: last4(fields.idNumber), scanInfo: b.scanInfo ?? null }, ipAddress: req.ip });
    });
    phases.delete(row.id);
    notify(row.id);
    return { ok: true };
  });

  /**
   * Live viewfinder: the phone sends a cropped camera frame about once a
   * second; answers whether the barcode could be read. Nothing is stored
   * and the link isn't used up. Limited per link.
   */
  const frameCount = new Map<string, number>();
  app.post("/public/capture/:token/decode", { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const { token } = z.object({ token: z.string() }).parse(req.params);
    const b = DecodeBody.parse(req.body);
    const row = await session(token, "id_scan");
    const n = (frameCount.get(row.id) ?? 0) + 1;
    frameCount.set(row.id, n);
    if (n > 600) throw new HttpError(429, "Too many tries on this link. Take a photo instead, or ask the front desk for a new link.");
    if (frameCount.size > 500) frameCount.clear();
    setPhase(row.id, "scanning");
    return decodeReply(await decodeFrame(b), true);
  });

  app.post("/public/capture/:token/signature", async (req) => {
    const { token } = z.object({ token: z.string() }).parse(req.params);
    const b = z.object({
      signerName: z.string().trim().min(2).max(120),
      answers: z.record(z.string(), z.boolean()).default({}),
      signatureDataUrl: z.string().startsWith("data:image/png;base64,").max(700_000),
    }).parse(req.body);
    const row = await session(token, "signature");
    const [claimed] = await db.update(s.captureSessions).set({ status: "received" }).where(and(eq(s.captureSessions.id, row.id), eq(s.captureSessions.status, "waiting"))).returning();
    if (!claimed) throw new HttpError(410, "This link was already used.");
    const [emp] = await db.select({ name: s.users.displayName }).from(s.users).where(eq(s.users.id, row.createdBy));
    try {
      const d = row.details as { templateId: string };
      const doc = await signDocument(ctx, {
        propertyId: row.propertyId, templateId: d.templateId, reservationId: row.reservationId!, signerName: b.signerName, answers: b.answers,
        signatureDataUrl: b.signatureDataUrl, method: "phone", stationId: row.stationId, collectedBy: row.createdBy, employeeName: emp?.name ?? null, testMode: false, ip: req.ip,
      });
      await db.update(s.captureSessions).set({ status: "used", usedAt: new Date(), resultId: doc.id }).where(eq(s.captureSessions.id, row.id));
      return { ok: true };
    } catch (e) {
      await db.update(s.captureSessions).set({ status: "waiting" }).where(eq(s.captureSessions.id, row.id));
      throw e;
    }
  });
};
