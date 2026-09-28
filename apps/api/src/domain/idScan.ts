/**
 * ID scans: store (encrypted), check (expired, under age, possible
 * duplicate guests, do-not-rent), and apply to the guest after an
 * employee reviews them.
 */
import { createHash } from "node:crypto";
import { and, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { writeAudit } from "../audit.js";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { SecretBox } from "../mfa.js";
import { emptyFields, parseAamva, type IdFields } from "./aamva.js";
import { addDays } from "./dates.js";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export function parseDataUrl(url: string, allowed = /^image\/(png|jpeg|webp)$/) {
  const m = url.match(/^data:([\w/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m || !allowed.test(m[1]!)) throw new Error("Expected a PNG or JPEG image");
  const bytes = Buffer.from(m[2]!, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("Image is too large (4 MB max)");
  if (bytes.length < 50) throw new Error("Image is empty");
  return { contentType: m[1]!, bytes };
}

export async function storeSecureFile(db: Db, secrets: SecretBox, f: { propertyId: string; purpose: string; dataUrl: string; createdBy: string | null; retainUntil?: string | null }) {
  const { contentType, bytes } = parseDataUrl(f.dataUrl);
  const [row] = await db.insert(s.secureFiles).values({
    propertyId: f.propertyId, purpose: f.purpose, contentType, sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), dataEnc: secrets.seal(f.dataUrl), retainUntil: f.retainUntil ?? null, createdBy: f.createdBy,
  }).returning({ id: s.secureFiles.id });
  return row!.id;
}

export async function readSecureFile(db: Db, secrets: SecretBox, propertyId: string, id: string) {
  const [row] = await db.select().from(s.secureFiles).where(and(eq(s.secureFiles.id, id), eq(s.secureFiles.propertyId, propertyId)));
  if (!row) return null;
  const dataUrl = secrets.open(row.dataEnc);
  return { ...row, dataUrl, bytes: parseDataUrl(dataUrl).bytes };
}

export const last4 = (n: string | null | undefined) => (n ? n.replace(/[^A-Za-z0-9]/g, "").slice(-4) || null : null);

export function ageOn(dob: string, day: string) {
  const [y, m, d] = dob.split("-").map(Number);
  const [ty, tm, td] = day.split("-").map(Number);
  return ty! - y! - (tm! < m! || (tm === m && td! < d!) ? 1 : 0);
}

export type Warning = { code: string; severity: "stop" | "check"; message: string; guestId?: string; guestName?: string };

/** Things staff must look at before approving. "stop" ones need an explicit OK. */
export async function scanWarnings(db: Db, propertyId: string, f: IdFields, today: string, minimumAge: number, excludeGuestId?: string | null) {
  const w: Warning[] = [];
  if (!f.expiresOn) w.push({ code: "no_expiry", severity: "check", message: "No expiration date was read. Check the ID by hand." });
  else if (f.expiresOn < today) w.push({ code: "expired", severity: "stop", message: `This ID expired on ${f.expiresOn}.` });
  else if (f.expiresOn < addDays(today, 30)) w.push({ code: "expires_soon", severity: "check", message: `This ID expires soon (${f.expiresOn}).` });
  if (f.dateOfBirth && minimumAge > 0) {
    const age = ageOn(f.dateOfBirth, today);
    if (age < minimumAge) w.push({ code: "under_age", severity: "stop", message: `Guest is ${age}. The hotel's minimum age is ${minimumAge}.` });
  }
  for (const [k, label] of [["firstName", "first name"], ["lastName", "last name"], ["dateOfBirth", "date of birth"], ["idNumber", "ID number"]] as const) {
    if (!f[k]) w.push({ code: `missing_${k}`, severity: "check", message: `No ${label} was read.` });
  }
  // Possible duplicates: same name and birthday, or the same ID (type, state, last 4).
  const conds = [];
  if (f.lastName && f.firstName) conds.push(and(ilike(s.guests.lastName, f.lastName), ilike(s.guests.firstName, f.firstName)));
  if (f.lastName && f.dateOfBirth) conds.push(and(ilike(s.guests.lastName, f.lastName), eq(s.guests.dateOfBirth, f.dateOfBirth)));
  const l4 = last4(f.idNumber);
  if (l4) conds.push(sql`exists (select 1 from guest_identifications gi where gi.guest_id = ${s.guests.id} and gi.number_last4 = ${l4} and coalesce(gi.issuing_region,'') = ${f.issuingRegion ?? ""})`);
  if (conds.length) {
    const matches = await db.select().from(s.guests).where(and(eq(s.guests.propertyId, propertyId), or(...conds), excludeGuestId ? ne(s.guests.id, excludeGuestId) : undefined)).limit(10);
    for (const g of matches) {
      const name = `${g.firstName} ${g.lastName}`;
      if (g.isDoNotRent) w.push({ code: "do_not_rent", severity: "stop", message: `${name} is marked Do Not Rent${g.doNotRentReason ? `: ${g.doNotRentReason}` : ""}.`, guestId: g.id, guestName: name });
      const sameDob = f.dateOfBirth && g.dateOfBirth === f.dateOfBirth;
      w.push({ code: "duplicate", severity: "check", message: `Possible existing guest: ${name}${sameDob ? " (same date of birth)" : ""}.`, guestId: g.id, guestName: name });
    }
  }
  return w;
}

export function scanFieldsFrom(input: { raw?: string | null; fields?: Partial<IdFields> | null }): IdFields {
  const base = input.raw ? parseAamva(input.raw) : emptyFields();
  for (const [k, v] of Object.entries(input.fields ?? {})) if (v !== undefined) (base as any)[k] = typeof v === "string" ? v.trim() || null : v;
  return base;
}

export async function createIdScan(db: Db, secrets: SecretBox, x: {
  propertyId: string; source: string; fields: IdFields; imageDataUrl?: string | null; reservationId?: string | null; guestId?: string | null;
  stationId?: string | null; deviceId?: string | null; captureSessionId?: string | null; testMode: boolean; userId: string | null;
  /** ID Scanning settings: keep the photo at all, and for how many days (0 = until deleted by hand). */
  storeIdImage: boolean; keepImagesDays: number; today: string;
}) {
  const imageFileId = x.imageDataUrl && x.storeIdImage
    ? await storeSecureFile(db, secrets, { propertyId: x.propertyId, purpose: "id_image", dataUrl: x.imageDataUrl, createdBy: x.userId, retainUntil: x.keepImagesDays > 0 ? addDays(x.today, x.keepImagesDays) : null })
    : null;
  const f = x.fields;
  const [row] = await db.insert(s.idScans).values({
    propertyId: x.propertyId, source: x.source, deviceId: x.deviceId ?? null, stationId: x.stationId ?? null, captureSessionId: x.captureSessionId ?? null,
    reservationId: x.reservationId ?? null, guestId: x.guestId ?? null, firstName: f.firstName, lastName: f.lastName, idType: f.idType,
    issuingRegion: f.issuingRegion, numberLast4: last4(f.idNumber), expiresOn: f.expiresOn, fieldsEnc: secrets.seal(JSON.stringify(f)),
    imageFileId, testMode: x.testMode, scannedBy: x.userId,
  }).returning();
  return row!;
}

/**
 * Deletes ID photos past their keep-until date (ID Scanning settings).
 * The scan's text details stay; only the image is removed.
 */
/**
 * Saves a reviewed ID: the identification on the guest (full number only
 * when the hotel keeps full numbers) and the scan marked approved.
 */
export async function recordApprovedId(tx: Db, secrets: SecretBox, x: {
  scanId: string; guestId: string; reservationId: string | null; fields: IdFields & Record<string, any>; keepFullNumber: boolean; warnings: Warning[]; userId: string; today: string;
}) {
  const f = x.fields;
  await tx.insert(s.guestIdentifications).values({
    guestId: x.guestId, idType: f.idType ?? "DL", issuingRegion: f.issuingRegion, numberLast4: last4(f.idNumber),
    numberEnc: x.keepFullNumber && f.idNumber ? secrets.seal(f.idNumber) : null, expiresOn: f.expiresOn, verifiedAt: x.today, idScanId: x.scanId, verifiedBy: x.userId,
  });
  await tx.update(s.idScans).set({
    status: "approved", guestId: x.guestId, reservationId: x.reservationId, reviewedBy: x.userId, reviewedAt: new Date(), warnings: x.warnings,
    firstName: f.firstName, lastName: f.lastName, idType: f.idType, issuingRegion: f.issuingRegion, numberLast4: last4(f.idNumber), expiresOn: f.expiresOn,
    fieldsEnc: secrets.seal(JSON.stringify(x.keepFullNumber ? f : { ...f, idNumber: null })),
  }).where(eq(s.idScans.id, x.scanId));
}

export async function purgeExpiredIdImages(db: Db, today = new Date().toISOString().slice(0, 10)) {
  return db.transaction(async (tx) => {
    const expired = await tx.select({ id: s.secureFiles.id, propertyId: s.secureFiles.propertyId }).from(s.secureFiles)
      .where(and(eq(s.secureFiles.purpose, "id_image"), sql`${s.secureFiles.retainUntil} < ${today}`));
    if (!expired.length) return 0;
    const ids = expired.map((e) => e.id);
    await tx.update(s.idScans).set({ imageFileId: null }).where(inArray(s.idScans.imageFileId, ids));
    await tx.delete(s.secureFiles).where(inArray(s.secureFiles.id, ids));
    for (const pid of new Set(expired.map((e) => e.propertyId))) {
      await writeAudit(tx, { propertyId: pid, actorUserId: null, actorSystem: "retention", action: "id_images.purged", subjectType: "property", subjectId: pid, after: { count: expired.filter((e) => e.propertyId === pid).length, before: today } });
    }
    return ids.length;
  });
}
