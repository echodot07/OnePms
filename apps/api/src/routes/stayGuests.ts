/**
 * Guests on a reservation: the booker plus additional guests sharing the
 * room, added at the desk from a scanned ID (reviewed by staff) and a photo.
 * The ID is checked the same way as any scan (expired, under age,
 * do-not-rent); "stop" warnings need a manager's OK. Removing a guest keeps
 * the record with the reason. Photos are stored encrypted.
 */
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import * as s from "@onepms/db";
import type { Db } from "@onepms/db";
import type { Ctx } from "../app.js";
import { HttpError, can, requireAuth, type AuthContext } from "../auth.js";
import { writeAudit } from "../audit.js";
import { businessDate } from "./auth.js";
import { interfaceConfig } from "../domain/interfaces.js";
import { readSecureFile, recordApprovedId, scanWarnings, storeSecureFile } from "../domain/idScan.js";
import { Fields, Image } from "./capture.js";

const Params = z.object({ id: z.uuid() });

export const stayGuestRoutes = (ctx: Ctx): FastifyPluginAsync => async (app) => {
  const { db } = ctx;
  const today = async (propertyId: string) => {
    const [p] = await db.select({ tz: s.properties.timezone }).from(s.properties).where(eq(s.properties.id, propertyId));
    return businessDate(ctx, propertyId, p!.tz);
  };
  const audit = (auth: AuthContext, req: FastifyRequest, action: string, subjectId: string, after: object) =>
    ({ propertyId: auth.propertyId, actorUserId: auth.user.id, action, subjectType: "reservation", subjectId, after, ipAddress: req.ip });
  const event = (tx: Db, reservationId: string, auth: AuthContext, eventType: string, details: object) =>
    tx.insert(s.reservationEvents).values({ reservationId, eventType, details, actorUserId: auth.user.id });
  async function reservationOf(auth: AuthContext, id: string) {
    const [r] = await db.select().from(s.reservations).where(and(eq(s.reservations.id, id), eq(s.reservations.propertyId, auth.propertyId)));
    if (!r) throw new HttpError(404, "Reservation not found");
    return r;
  }
  const savePhoto = async (tx: Db, auth: AuthContext, guestId: string, dataUrl: string) => {
    const fileId = await storeSecureFile(tx, ctx.secrets, { propertyId: auth.propertyId, purpose: "guest_photo", dataUrl, createdBy: auth.user.id });
    await tx.update(s.guests).set({ photoFileId: fileId, updatedAt: new Date() }).where(eq(s.guests.id, guestId));
    return fileId;
  };

  /** Everyone on the reservation: the booker first, then additional guests (current and removed). */
  app.get("/reservations/:id/guests", { preHandler: can("reservation.view") }, async (req) => {
    const auth = requireAuth(req);
    const r = await reservationOf(auth, Params.parse(req.params).id);
    const ids = async (guestId: string) => (await db.select({ n: s.guestIdentifications.id }).from(s.guestIdentifications).where(eq(s.guestIdentifications.guestId, guestId))).length > 0;
    const [primary] = await db.select().from(s.guests).where(eq(s.guests.id, r.primaryGuestId));
    const extra = await db.select({ rg: s.reservationGuests, g: s.guests, by: s.users.displayName }).from(s.reservationGuests)
      .innerJoin(s.guests, eq(s.guests.id, s.reservationGuests.guestId)).leftJoin(s.users, eq(s.users.id, s.reservationGuests.addedBy))
      .where(eq(s.reservationGuests.reservationId, r.id)).orderBy(asc(s.reservationGuests.addedAt));
    const view = (g: typeof s.guests.$inferSelect) => ({ guestId: g.id, firstName: g.firstName, lastName: g.lastName, dateOfBirth: g.dateOfBirth, hasPhoto: !!g.photoFileId, isDoNotRent: g.isDoNotRent });
    const people = [
      { id: null, primary: true, ...view(primary!), idOnFile: await ids(primary!.id), addedAt: null, addedBy: null, removedAt: null, removeReason: null },
      ...(await Promise.all(extra.map(async (x) => ({ id: x.rg.id, primary: false, ...view(x.g), idOnFile: await ids(x.g.id), addedAt: x.rg.addedAt, addedBy: x.by, removedAt: x.rg.removedAt, removeReason: x.rg.removeReason })))),
    ];
    const inRoom = people.filter((p) => !p.removedAt).length;
    return { guests: people, inRoom, booked: { adults: r.adults, children: r.children } };
  });

  /**
   * Add a guest from a reviewed ID scan (or typed details) and a photo.
   * guestId: an existing guest profile (e.g. the duplicate warning found them).
   */
  app.post("/reservations/:id/guests", { preHandler: can("guest.id_scan"), bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const r = await reservationOf(auth, Params.parse(req.params).id);
    const b = z.object({
      idScanId: z.uuid(), fields: Fields, guestId: z.uuid().nullable().optional(),
      photoDataUrl: Image.nullable().optional(), acknowledgeWarnings: z.boolean().default(false),
    }).parse(req.body);
    if (!["confirmed", "checked_in"].includes(r.status)) throw new HttpError(409, "Guests can only be added to a booked or in-house reservation");
    const [scan] = await db.select().from(s.idScans).where(and(eq(s.idScans.id, b.idScanId), eq(s.idScans.propertyId, auth.propertyId)));
    if (!scan) throw new HttpError(404, "Scan not found");
    if (scan.status !== "pending_review") throw new HttpError(409, `This scan was already ${scan.status === "approved" ? "approved" : "rejected"}.`);
    const stored = JSON.parse(ctx.secrets.open(scan.fieldsEnc));
    const edited = { ...b.fields };
    if (edited.idNumber?.startsWith("••")) delete edited.idNumber;
    const fields = { ...stored, ...edited };
    if (!fields.firstName?.trim() || !fields.lastName?.trim()) throw new HttpError(400, "First and last name are needed to add a guest");
    if (b.guestId) {
      const [g] = await db.select({ id: s.guests.id }).from(s.guests).where(and(eq(s.guests.id, b.guestId), eq(s.guests.propertyId, auth.propertyId)));
      if (!g) throw new HttpError(404, "Guest not found");
      if (b.guestId === r.primaryGuestId) throw new HttpError(409, "That's the guest the reservation is booked for. Use Scan ID on the reservation instead.");
    }
    const cfg = await interfaceConfig(db, auth.propertyId, "id_scan");
    const bd = await today(auth.propertyId);
    const warnings = await scanWarnings(db, auth.propertyId, fields, bd, cfg.settings.minimumAge, b.guestId ?? null);
    const stops = warnings.filter((w) => w.severity === "stop");
    if (stops.length && !b.acknowledgeWarnings) throw new HttpError(409, `Check before adding: ${stops.map((w) => w.message).join(" ")}`);
    return db.transaction(async (tx) => {
      let guestId = b.guestId ?? null;
      if (!guestId) {
        const [g] = await tx.insert(s.guests).values({
          propertyId: auth.propertyId, firstName: fields.firstName.trim(), lastName: fields.lastName.trim(), dateOfBirth: fields.dateOfBirth ?? null,
          address: fields.address ?? null, city: fields.city ?? null, region: fields.region ?? null, postalCode: fields.postalCode ?? null, country: fields.country ?? null,
        }).returning();
        guestId = g!.id;
        await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "guest.created", subjectType: "guest", subjectId: guestId, after: { name: `${fields.firstName} ${fields.lastName}`, from: "id_scan" }, ipAddress: req.ip });
      }
      const [already] = await tx.select({ id: s.reservationGuests.id }).from(s.reservationGuests)
        .where(and(eq(s.reservationGuests.reservationId, r.id), eq(s.reservationGuests.guestId, guestId), isNull(s.reservationGuests.removedAt)));
      if (already) throw new HttpError(409, "This guest is already on the reservation");
      await recordApprovedId(tx, ctx.secrets, { scanId: scan.id, guestId, reservationId: r.id, fields, keepFullNumber: cfg.settings.storeFullIdNumber, warnings, userId: auth.user.id, today: bd });
      const photoFileId = b.photoDataUrl ? await savePhoto(tx, auth, guestId, b.photoDataUrl) : null;
      const [row] = await tx.insert(s.reservationGuests).values({ propertyId: auth.propertyId, reservationId: r.id, guestId, idScanId: scan.id, photoFileId, addedBy: auth.user.id }).returning();
      await event(tx, r.id, auth, "guest_added", { guestId, name: `${fields.firstName} ${fields.lastName}`, withPhoto: !!photoFileId, idLast4: scan.numberLast4 ?? null, warningsAcknowledged: stops.map((w) => w.code) });
      await writeAudit(tx, audit(auth, req, "reservation.guest_added", r.id, { guestId, name: `${fields.firstName} ${fields.lastName}`, idScanId: scan.id, withPhoto: !!photoFileId, warningsAcknowledged: stops.map((w) => w.code), testMode: scan.testMode }));
      return { ok: true, id: row!.id, guestId };
    });
  });

  app.post("/reservations/:id/guests/:rgId/remove", { preHandler: can("reservation.modify") }, async (req) => {
    const auth = requireAuth(req);
    const { id, rgId } = z.object({ id: z.uuid(), rgId: z.uuid() }).parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(3, "say why").max(300) }).parse(req.body);
    await reservationOf(auth, id);
    return db.transaction(async (tx) => {
      const [row] = await tx.update(s.reservationGuests).set({ removedAt: new Date(), removedBy: auth.user.id, removeReason: reason })
        .where(and(eq(s.reservationGuests.id, rgId), eq(s.reservationGuests.reservationId, id), isNull(s.reservationGuests.removedAt))).returning();
      if (!row) throw new HttpError(404, "That guest isn't on the reservation");
      await event(tx, id, auth, "guest_removed", { guestId: row.guestId, reason });
      await writeAudit(tx, audit(auth, req, "reservation.guest_removed", id, { guestId: row.guestId, reason }));
      return { ok: true };
    });
  });

  /** Take or replace a guest's desk photo (any guest, including the booker). */
  app.post("/guests/:id/photo", { preHandler: can("guest.edit"), bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const auth = requireAuth(req);
    const { id } = Params.parse(req.params);
    const { dataUrl } = z.object({ dataUrl: Image }).parse(req.body);
    const [g] = await db.select({ id: s.guests.id }).from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
    if (!g) throw new HttpError(404, "Guest not found");
    return db.transaction(async (tx) => {
      await savePhoto(tx, auth, id, dataUrl);
      await writeAudit(tx, { propertyId: auth.propertyId, actorUserId: auth.user.id, action: "guest.photo_taken", subjectType: "guest", subjectId: id, ipAddress: req.ip });
      return { ok: true };
    });
  });

  app.get("/guests/:id/photo", { preHandler: can("guest.view") }, async (req, reply) => {
    const auth = requireAuth(req);
    const { id } = Params.parse(req.params);
    const [g] = await db.select({ file: s.guests.photoFileId }).from(s.guests).where(and(eq(s.guests.id, id), eq(s.guests.propertyId, auth.propertyId)));
    if (!g?.file) throw new HttpError(404, "No photo");
    const f = await readSecureFile(db, ctx.secrets, auth.propertyId, g.file);
    if (!f) throw new HttpError(404, "No photo");
    return reply.type(f.contentType).header("cache-control", "private, no-store").send(f.bytes);
  });
};
